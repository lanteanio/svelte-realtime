import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	live,
	guard,
	realtime,
	pushHooks,
	combineCounts,
	combineMerge,
	createDeadLetterStore,
	__register,
	__registerGuard,
	handleRpc,
	close,
	_prepareHmr,
	_resetRevocationRegistry,
	_resetPushRegistry,
	_setCapsForTest,
	_resetCapsForTest,
	_resetInvalidationWatch
} from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './helpers/runtime-clock.js';

function deferred() {
	let resolve, reject;
	const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function uploadChunk({ streamId = 1, seq = 0, path = 'up/file', size = 0, last = false, credit = false, fill = 0x41 } = {}) {
	const header = seq === 0
		? new TextEncoder().encode(JSON.stringify(credit ? { path, args: [] } : { rpc: path, args: [] }))
		: null;
	const offset = header ? 12 + header.length : 10;
	const bytes = new Uint8Array(offset + size);
	const view = new DataView(bytes.buffer);
	bytes[0] = 1;
	bytes[1] = (header ? 1 : 0) | (last ? 2 : 0);
	view.setUint32(2, streamId);
	view.setUint32(6, seq);
	if (header) {
		view.setUint16(10, header.length);
		bytes.set(header, 12);
	}
	if (size > 0) bytes.fill(fill, offset);
	return bytes.buffer;
}

function uploadCancel(streamId = 1) {
	const bytes = new Uint8Array(6);
	const view = new DataView(bytes.buffer);
	bytes[0] = 2;
	bytes[1] = 0x10;
	view.setUint32(2, streamId);
	return bytes.buffer;
}

const flush = () => new Promise((r) => setImmediate(r));
const streamHex = (streamId) => (streamId >>> 0).toString(16).padStart(8, '0');
const uploadResponses = (platform, streamId = 1) =>
	platform.sent.filter((f) => f.topic === '__upload' && f.event === streamHex(streamId) && typeof f.data.ok === 'boolean');
const creditFrames = (platform, streamId = 1) =>
	platform.sent.filter((f) => f.topic === '__upload' && f.event === streamHex(streamId) && f.data.flow === 1);

describe('live.upload timeout, chunkTimeoutMs, pendingChunks cap, and reauthEvery chunk gating', () => {
	let ws, platform;

	beforeEach(() => {
		_prepareHmr();
		_resetTenantResolver();
		_resetInvalidationWatch();
		ws = mockWs({ id: 'u1' });
		platform = mockPlatform();
	});

	afterEach(async () => {
		releaseRuntimeClock();
		vi.useRealTimers();
		close(ws, { platform });
		await flush();
		_prepareHmr();
		_resetTenantResolver();
		_resetInvalidationWatch();
		_resetRevocationRegistry();
		_resetPushRegistry();
		_resetCapsForTest();
	});

	it('validates chunkTimeoutMs and enforces both timeout and chunkTimeoutMs', async () => {
		expect(() => live.upload(async () => {}, { chunkTimeoutMs: 0 })).toThrow(/chunkTimeoutMs/);
		expect(() => live.upload(async () => {}, { chunkTimeoutMs: -5 })).toThrow(/chunkTimeoutMs/);
		expect(() => live.upload(async () => {}, { chunkTimeoutMs: 1.5 })).toThrow(/chunkTimeoutMs/);
		expect(() => live.upload(async () => {}, { chunkTimeoutMs: 2147483648 })).toThrow(/chunkTimeoutMs/);
		expect(() => live.upload(async () => {}, { chunkTimeoutMs: Infinity })).not.toThrow();

		vi.useFakeTimers();
		installFakeRuntimeClock();

		// 1. chunkTimeoutMs aborts a stalled upload and frees its concurrency slot.
		let abortedChunk = false;
		const started1 = deferred();
		__register('up/stall', live.upload(async (ctx) => {
			started1.resolve();
			try {
				for await (const _ of ctx.stream) {}
			} finally {
				abortedChunk = ctx.abortSignal.aborted;
			}
			return 'done';
		}, { chunkTimeoutMs: 50, maxConcurrentPerSession: 1 }));

		handleRpc(ws, uploadChunk({ streamId: 1, seq: 0, path: 'up/stall', size: 2, last: false }), platform);
		await started1.promise;
		await vi.advanceTimersByTimeAsync(60);
		expect(uploadResponses(platform, 1)).toHaveLength(1);
		expect(uploadResponses(platform, 1)[0].data).toMatchObject({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') });
		expect(abortedChunk).toBe(true);

		// Concurrency slot was released, so a fresh upload succeeds immediately.
		handleRpc(ws, uploadChunk({ streamId: 2, seq: 0, path: 'up/stall', size: 2, last: true }), platform);
		await vi.advanceTimersByTimeAsync(10);
		expect(uploadResponses(platform, 2)).toHaveLength(1);
		expect(uploadResponses(platform, 2)[0].data).toMatchObject({ ok: true, data: 'done' });

		// 2. Total timeout aborts a long-running upload even when chunks keep arriving.
		const started2 = deferred();
		let abortedTotal = false;
		__register('up/total', live.upload(async (ctx) => {
			started2.resolve();
			try {
				for await (const _ of ctx.stream) {}
			} finally {
				abortedTotal = ctx.abortSignal.aborted;
			}
			return 'never';
		}, { timeout: 100, chunkTimeoutMs: 80 }));

		handleRpc(ws, uploadChunk({ streamId: 3, seq: 0, path: 'up/total', size: 1, last: false }), platform);
		await started2.promise;
		await vi.advanceTimersByTimeAsync(40);
		handleRpc(ws, uploadChunk({ streamId: 3, seq: 1, path: 'up/total', size: 1, last: false }), platform);
		await vi.advanceTimersByTimeAsync(40);
		handleRpc(ws, uploadChunk({ streamId: 3, seq: 2, path: 'up/total', size: 1, last: false }), platform);
		await vi.advanceTimersByTimeAsync(30);
		expect(uploadResponses(platform, 3)).toHaveLength(1);
		expect(uploadResponses(platform, 3)[0].data).toMatchObject({ ok: false, code: 'TIMEOUT', error: 'upload timed out' });
		expect(abortedTotal).toBe(true);

		// A legitimate pause over 30 seconds still completes.
		const started3 = deferred();
		__register('up/default-slow', live.upload(async (ctx) => {
			started3.resolve();
			let total = 0;
			for await (const chunk of ctx.stream) total += chunk.byteLength;
			return total;
		}));
		handleRpc(ws, uploadChunk({ streamId: 4, seq: 0, path: 'up/default-slow', size: 2, last: false }), platform);
		await started3.promise;
		await vi.advanceTimersByTimeAsync(35_000);
		expect(uploadResponses(platform, 4)).toHaveLength(0);
		handleRpc(ws, uploadChunk({ streamId: 4, seq: 1, path: 'up/default-slow', size: 3, last: true }), platform);
		await vi.advanceTimersByTimeAsync(10);
		expect(uploadResponses(platform, 4)).toHaveLength(1);
		expect(uploadResponses(platform, 4)[0].data).toMatchObject({ ok: true, data: 5 });
	});

	it('defaults to two minutes between chunks and keeps the explicit opt-out', async () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		const consume = async ctx => {
			let total = 0;
			for await (const chunk of ctx.stream) total += chunk.byteLength;
			return total;
		};
		__register('up/finite', live.upload(ctx => consume(ctx)));
		__register('up/unlimited', live.upload(ctx => consume(ctx), { chunkTimeoutMs: Infinity }));
		for (const [streamId, path] of [[1, 'up/finite'], [2, 'up/unlimited']]) {
			handleRpc(ws, uploadChunk({ streamId, path, size: 2, credit: true }), platform);
		}
		await vi.advanceTimersByTimeAsync(119_999);
		expect(uploadResponses(platform, 1)).toHaveLength(0);
		expect(creditFrames(platform, 1).length).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(uploadResponses(platform, 1).map(f => f.data)).toEqual([
			expect.objectContaining({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') })
		]);
		expect(uploadResponses(platform, 2)).toHaveLength(0);
		handleRpc(ws, uploadChunk({ streamId: 2, seq: 1, size: 3, last: true }), platform);
		await vi.advanceTimersByTimeAsync(10);
		expect(uploadResponses(platform, 2)[0].data).toMatchObject({ ok: true, data: 5 });
	});

	it('keeps the original deadline when a credit top-up arrives before the window runs out', async () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		const consume = deferred();
		const started = deferred();
		__register('up/slow-reader', live.upload(async ctx => {
			started.resolve();
			await consume.promise;
			for await (const chunk of ctx.stream) void chunk;
		}, { maxBufferedChunks: 2 }));
		handleRpc(ws, uploadChunk({ path: 'up/slow-reader', size: 2, credit: true }), platform);
		await started.promise;
		expect(creditFrames(platform, 1)).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(100_000);
		consume.resolve();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(creditFrames(platform, 1)).toHaveLength(2);
		expect(uploadResponses(platform, 1)[0]?.data).toMatchObject({ ok: false, code: 'TIMEOUT' });
	});

	it('pauses chunkTimeoutMs while credit window is exhausted, fires once credit resumes, and clears it on EOF', async () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();

		const allowConsume1 = deferred();
		const started1 = deferred();
		let aborted1 = false;
		__register('up/slow-stall', live.upload(async (ctx) => {
			started1.resolve();
			try {
				await allowConsume1.promise;
				for await (const _ of ctx.stream) {}
			} finally {
				aborted1 = ctx.abortSignal.aborted;
			}
			return 'never';
		}, { maxBufferedChunks: 1, chunkTimeoutMs: 50, timeout: 5000 }));

		// Credit mode starts with creditEnd = 1 (chunk 0 uses the sole credit).
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 0, path: 'up/slow-stall', size: 3, last: false, credit: true }), platform);
		await started1.promise;
		// Handler hasn't consumed chunk 0 -> credit window is full -> chunkTimeoutMs must NOT fire.
		await vi.advanceTimersByTimeAsync(150);
		expect(uploadResponses(platform, 1)).toHaveLength(0);

		// Handler consumes chunk 0 -> server grants credit -> client stays silent -> chunkTimeoutMs MUST fire.
		allowConsume1.resolve();
		await vi.advanceTimersByTimeAsync(10);
		expect(creditFrames(platform, 1).length).toBeGreaterThanOrEqual(1);
		expect(uploadResponses(platform, 1)).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(50);
		expect(uploadResponses(platform, 1)).toHaveLength(1);
		expect(uploadResponses(platform, 1)[0].data).toMatchObject({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') });
		expect(aborted1).toBe(true);

		// Second stream: once credit resumes and the client sends EOF, post-EOF handler work
		// longer than chunkTimeoutMs must NOT trigger a chunk timeout.
		const allowConsume2 = deferred();
		const allowFinish2 = deferred();
		const started2 = deferred();
		__register('up/slow-eof', live.upload(async (ctx) => {
			started2.resolve();
			await allowConsume2.promise;
			let total = 0;
			for await (const chunk of ctx.stream) total += chunk.byteLength;
			await allowFinish2.promise;
			return total;
		}, { maxBufferedChunks: 1, chunkTimeoutMs: 50, timeout: 5000 }));

		handleRpc(ws, uploadChunk({ streamId: 2, seq: 0, path: 'up/slow-eof', size: 3, last: false, credit: true }), platform);
		await started2.promise;
		await vi.advanceTimersByTimeAsync(150);
		expect(uploadResponses(platform, 2)).toHaveLength(0);

		allowConsume2.resolve();
		await vi.advanceTimersByTimeAsync(10);
		expect(creditFrames(platform, 2).length).toBeGreaterThanOrEqual(1);
		handleRpc(ws, uploadChunk({ streamId: 2, seq: 1, path: 'up/slow-eof', size: 4, last: true, credit: true }), platform);

		await vi.advanceTimersByTimeAsync(150);
		expect(uploadResponses(platform, 2)).toHaveLength(0);

		allowFinish2.resolve();
		await vi.advanceTimersByTimeAsync(10);
		expect(uploadResponses(platform, 2)).toHaveLength(1);
		expect(uploadResponses(platform, 2)[0].data).toMatchObject({ ok: true, data: 7 });
	});

	it('does not pause or extend chunkTimeoutMs on zero-byte non-final frames in credit or legacy mode', async () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();

		// Credit mode: chunk 0 + 64 zero-byte non-final frames exhaust creditEnd (65) while queueLength === 0.
		// The idle deadline must still fire TIMEOUT and release the concurrency slot.
		let abortedCredit = false;
		const started1 = deferred();
		__register('up/zero-credit', live.upload(async (ctx) => {
			started1.resolve();
			try {
				for await (const _ of ctx.stream) {}
			} finally {
				abortedCredit = ctx.abortSignal.aborted;
			}
			return 'done';
		}, { maxBufferedChunks: 64, chunkTimeoutMs: 50, maxConcurrentPerSession: 1 }));

		handleRpc(ws, uploadChunk({ streamId: 1, seq: 0, path: 'up/zero-credit', size: 0, last: false, credit: true }), platform);
		await started1.promise;
		await vi.advanceTimersByTimeAsync(20);
		expect(creditFrames(platform, 1).at(-1)?.data.creditEnd).toBe(65);
		for (let seq = 1; seq <= 32; seq++) {
			handleRpc(ws, uploadChunk({ streamId: 1, seq, path: 'up/zero-credit', size: 0, last: false, credit: true }), platform);
		}
		await vi.advanceTimersByTimeAsync(20);
		for (let seq = 33; seq <= 64; seq++) {
			handleRpc(ws, uploadChunk({ streamId: 1, seq, path: 'up/zero-credit', size: 0, last: false, credit: true }), platform);
		}
		expect(uploadResponses(platform, 1)).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(15);
		expect(uploadResponses(platform, 1)).toHaveLength(1);
		expect(uploadResponses(platform, 1)[0].data).toMatchObject({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') });
		expect(abortedCredit).toBe(true);

		// Concurrency slot released: a fresh upload succeeds immediately.
		handleRpc(ws, uploadChunk({ streamId: 2, seq: 0, path: 'up/zero-credit', size: 2, last: true, credit: true }), platform);
		await vi.advanceTimersByTimeAsync(10);
		expect(uploadResponses(platform, 2)).toHaveLength(1);
		expect(uploadResponses(platform, 2)[0].data).toMatchObject({ ok: true, data: 'done' });

		// Also verify non-empty chunk 0 followed by 63 zero-byte non-final frames exhausting creditEnd (64)
		// once the handler drains chunk 0 still times out with TIMEOUT and frees the slot.
		let abortedCredit2 = false;
		const started1b = deferred();
		__register('up/zero-credit-after-data', live.upload(async (ctx) => {
			started1b.resolve();
			try {
				for await (const _ of ctx.stream) {}
			} finally {
				abortedCredit2 = ctx.abortSignal.aborted;
			}
			return 'done2';
		}, { maxBufferedChunks: 64, chunkTimeoutMs: 50, maxConcurrentPerSession: 1 }));

		handleRpc(ws, uploadChunk({ streamId: 20, seq: 0, path: 'up/zero-credit-after-data', size: 2, last: false, credit: true }), platform);
		await started1b.promise;
		await vi.advanceTimersByTimeAsync(20);
		expect(creditFrames(platform, 20).at(-1)?.data.creditEnd).toBe(64);
		for (let seq = 1; seq <= 63; seq++) {
			handleRpc(ws, uploadChunk({ streamId: 20, seq, path: 'up/zero-credit-after-data', size: 0, last: false, credit: true }), platform);
		}
		expect(uploadResponses(platform, 20)).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(35);
		expect(uploadResponses(platform, 20)).toHaveLength(1);
		expect(uploadResponses(platform, 20)[0].data).toMatchObject({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') });
		expect(abortedCredit2).toBe(true);

		// Legacy mode: zero-byte non-final keepalives must not extend chunkTimeoutMs.
		let abortedLegacy = false;
		const started3 = deferred();
		__register('up/zero-legacy', live.upload(async (ctx) => {
			started3.resolve();
			try {
				for await (const _ of ctx.stream) {}
			} finally {
				abortedLegacy = ctx.abortSignal.aborted;
			}
			return 'never';
		}, { chunkTimeoutMs: 50, maxConcurrentPerSession: 1 }));

		handleRpc(ws, uploadChunk({ streamId: 3, seq: 0, path: 'up/zero-legacy', size: 2, last: false }), platform);
		await started3.promise;
		await vi.advanceTimersByTimeAsync(35);
		handleRpc(ws, uploadChunk({ streamId: 3, seq: 1, path: 'up/zero-legacy', size: 0, last: false }), platform);
		await vi.advanceTimersByTimeAsync(20);
		expect(uploadResponses(platform, 3)).toHaveLength(1);
		expect(uploadResponses(platform, 3)[0].data).toMatchObject({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') });
		expect(abortedLegacy).toBe(true);
	});

	it('clears chunk and total upload timers on client cancel and disconnect during paused and resumed credit windows', async () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		const activeTimers = new Map();
		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
			const id = origSetTimeout((...cbArgs) => {
				activeTimers.delete(id);
				return fn(...cbArgs);
			}, ms, ...args);
			activeTimers.set(id, ms);
			return id;
		});
		const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
			activeTimers.delete(id);
			return origClearTimeout(id);
		});
		try {
			// 1. Client cancel during paused credit window (chunkTimer paused, totalTimer armed).
			const startedPaused = deferred();
			const holdPaused = deferred();
			let abortedPaused = false;
			__register('up/cancel-paused', live.upload(async (ctx) => {
				startedPaused.resolve();
				try {
					await holdPaused.promise;
					for await (const _ of ctx.stream) {}
				} finally {
					abortedPaused = ctx.abortSignal.aborted;
				}
			}, { maxBufferedChunks: 1, chunkTimeoutMs: 50, timeout: 200 }));

			handleRpc(ws, uploadChunk({ streamId: 10, seq: 0, path: 'up/cancel-paused', size: 3, last: false, credit: true }), platform);
			await startedPaused.promise;
			expect([...activeTimers.values()]).toEqual([200]);
			handleRpc(ws, uploadCancel(10), platform);
			holdPaused.resolve();
			await vi.advanceTimersByTimeAsync(1);
			expect(uploadResponses(platform, 10)).toHaveLength(1);
			expect(uploadResponses(platform, 10)[0].data).toMatchObject({ ok: false, code: 'CANCELLED' });
			expect(abortedPaused).toBe(true);
			expect(activeTimers.size).toBe(0);
			await vi.advanceTimersByTimeAsync(300);
			expect(uploadResponses(platform, 10)).toHaveLength(1);

			// 2. Client cancel during resumed credit window (both chunkTimer and totalTimer armed).
			const startedResumed = deferred();
			let abortedResumed = false;
			__register('up/cancel-resumed', live.upload(async (ctx) => {
				startedResumed.resolve();
				try {
					for await (const _ of ctx.stream) {}
				} finally {
					abortedResumed = ctx.abortSignal.aborted;
				}
			}, { maxBufferedChunks: 1, chunkTimeoutMs: 50, timeout: 200 }));

			handleRpc(ws, uploadChunk({ streamId: 11, seq: 0, path: 'up/cancel-resumed', size: 3, last: false, credit: true }), platform);
			await startedResumed.promise;
			await vi.advanceTimersByTimeAsync(10);
			expect(creditFrames(platform, 11).length).toBeGreaterThanOrEqual(1);
			expect([...activeTimers.values()].sort((a, b) => a - b)).toEqual([50, 200]);
			handleRpc(ws, uploadCancel(11), platform);
			await vi.advanceTimersByTimeAsync(1);
			expect(uploadResponses(platform, 11)).toHaveLength(1);
			expect(uploadResponses(platform, 11)[0].data).toMatchObject({ ok: false, code: 'CANCELLED' });
			expect(abortedResumed).toBe(true);
			expect(activeTimers.size).toBe(0);
			await vi.advanceTimersByTimeAsync(300);
			expect(uploadResponses(platform, 11)).toHaveLength(1);

			// 3. Disconnect during both paused and resumed credit windows clears all upload timers.
			const ws2 = mockWs({ id: 'u2' });
			const startedDiscPaused = deferred();
			const holdDiscPaused = deferred();
			const startedDiscResumed = deferred();
			let abortedDiscPaused = false;
			let abortedDiscResumed = false;
			__register('up/disc-paused', live.upload(async (ctx) => {
				startedDiscPaused.resolve();
				try {
					await holdDiscPaused.promise;
					for await (const _ of ctx.stream) {}
				} finally {
					abortedDiscPaused = ctx.abortSignal.aborted;
				}
			}, { maxBufferedChunks: 1, chunkTimeoutMs: 50, timeout: 200 }));
			__register('up/disc-resumed', live.upload(async (ctx) => {
				startedDiscResumed.resolve();
				try {
					for await (const _ of ctx.stream) {}
				} finally {
					abortedDiscResumed = ctx.abortSignal.aborted;
				}
			}, { maxBufferedChunks: 1, chunkTimeoutMs: 50, timeout: 200 }));

			handleRpc(ws2, uploadChunk({ streamId: 12, seq: 0, path: 'up/disc-paused', size: 3, last: false, credit: true }), platform);
			handleRpc(ws2, uploadChunk({ streamId: 13, seq: 0, path: 'up/disc-resumed', size: 3, last: false, credit: true }), platform);
			await Promise.all([startedDiscPaused.promise, startedDiscResumed.promise]);
			await vi.advanceTimersByTimeAsync(10);
			expect(creditFrames(platform, 13).length).toBeGreaterThanOrEqual(1);
			expect([...activeTimers.values()].sort((a, b) => a - b)).toEqual([50, 200, 200]);
			close(ws2, { platform });
			holdDiscPaused.resolve();
			await vi.advanceTimersByTimeAsync(1);
			expect(abortedDiscPaused).toBe(true);
			expect(abortedDiscResumed).toBe(true);
			expect(activeTimers.size).toBe(0);
			await vi.advanceTimersByTimeAsync(300);
			expect(uploadResponses(platform, 12)).toHaveLength(0);
			expect(uploadResponses(platform, 13)).toHaveLength(0);
		} finally {
			setSpy.mockRestore();
			clearSpy.mockRestore();
		}
	});

	it('enforces maxBufferedChunks when draining pendingChunks on upload start', async () => {
		const gate = deferred();
		__registerGuard('up', guard(() => gate.promise));
		__register('up/pending', live.upload(async (ctx) => {
			let n = 0;
			for await (const _ of ctx.stream) n++;
			return n;
		}, { maxBufferedChunks: 2 }));

		// Send 4 non-empty legacy chunks while guard is still pending.
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 0, path: 'up/pending', size: 2, last: false }), platform);
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 1, path: 'up/pending', size: 2, last: false }), platform);
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 2, path: 'up/pending', size: 2, last: false }), platform);
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 3, path: 'up/pending', size: 2, last: true }), platform);
		gate.resolve();
		await vi.waitFor(() => expect(uploadResponses(platform, 1)).toHaveLength(1));
		expect(uploadResponses(platform, 1)[0].data).toMatchObject({ ok: false, code: 'FLOW_BACKPRESSURE' });
	});

	it('gates chunks and credits during async reauthEvery, re-triggers grantCredit on success, and releases byte quotas on reject', async () => {
		const reauthGate = deferred();
		const started = deferred();
		let checks = 0;
		const seenBytes = [];
		__registerGuard('up', guard(() => (++checks === 1 ? undefined : reauthGate.promise)));
		__register('up/gated', live.upload(async (ctx) => {
			started.resolve();
			for await (const chunk of ctx.stream) seenBytes.push(chunk[0]);
			return seenBytes.length;
		}, { reauthEvery: 4, maxBufferedChunks: 2, maxBufferedBytesTotal: 10 }));

		// Credit mode upload. Chunk 0 (2 bytes, below reauthEvery=4) is delivered immediately.
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 0, path: 'up/gated', size: 2, last: false, credit: true, fill: 0x11 }), platform);
		await started.promise;
		await flush();
		expect(seenBytes).toEqual([0x11]);
		const creditsBeforeReauth = creditFrames(platform, 1).length;
		expect(creditsBeforeReauth).toBeGreaterThanOrEqual(1);

		// Chunk 1 (4 bytes) crosses reauthEvery=4 -> must be HELD until reauthGate settles!
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 1, path: 'up/gated', size: 4, last: false, credit: true, fill: 0x22 }), platform);
		await flush();
		expect(checks).toBe(2);
		expect(seenBytes).toEqual([0x11]); // Triggering chunk NOT delivered yet!
		expect(creditFrames(platform, 1).length).toBe(creditsBeforeReauth); // Credits withheld!

		// Resolve re-auth -> held chunk delivers AND grantCredit re-triggers so upload does not deadlock.
		reauthGate.resolve();
		await vi.waitFor(() => expect(seenBytes).toEqual([0x11, 0x22]));
		await vi.waitFor(() => expect(creditFrames(platform, 1).length).toBeGreaterThan(creditsBeforeReauth));

		// Send final chunk (2 bytes, below next reauthEvery) -> completes cleanly.
		handleRpc(ws, uploadChunk({ streamId: 1, seq: 2, path: 'up/gated', size: 2, last: true, credit: true, fill: 0x33 }), platform);
		await vi.waitFor(() => expect(uploadResponses(platform, 1)).toHaveLength(1));
		expect(uploadResponses(platform, 1)[0].data).toMatchObject({ ok: true, data: 3 });
		expect(seenBytes).toEqual([0x11, 0x22, 0x33]);

		// Now test REJECT path: triggering chunk never reaches handler AND held bytes are freed for a subsequent upload.
		const rejectGate = deferred();
		const started2 = deferred();
		let checks2 = 0;
		const seen2 = [];
		__registerGuard('up2', guard(() => (++checks2 === 1 ? undefined : rejectGate.promise)));
		__register('up2/rej', live.upload(async (ctx) => {
			started2.resolve();
			for await (const chunk of ctx.stream) seen2.push(chunk[0]);
			return seen2.length;
		}, { reauthEvery: 4, maxBufferedChunks: 4, maxBufferedBytesTotal: 8 }));

		handleRpc(ws, uploadChunk({ streamId: 2, seq: 0, path: 'up2/rej', size: 2, last: false, fill: 0x44 }), platform);
		await started2.promise;
		await flush();
		expect(seen2).toEqual([0x44]);

		handleRpc(ws, uploadChunk({ streamId: 2, seq: 1, path: 'up2/rej', size: 6, last: false, fill: 0x55 }), platform);
		await flush();
		expect(seen2).toEqual([0x44]); // Held!
		rejectGate.reject(new Error('session revoked'));
		await vi.waitFor(() => expect(uploadResponses(platform, 2)).toHaveLength(1));
		expect(uploadResponses(platform, 2)[0].data).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(seen2).toEqual([0x44]); // Triggering chunk NEVER reached handler!

		// Held 6 bytes were released -> a new 8-byte upload fits within maxBufferedBytesTotal=8!
		checks2 = 0;
		handleRpc(ws, uploadChunk({ streamId: 3, seq: 0, path: 'up2/rej', size: 3, last: true, fill: 0x66 }), platform);
		await vi.waitFor(() => expect(uploadResponses(platform, 3)).toHaveLength(1));
		expect(uploadResponses(platform, 3)[0].data).toMatchObject({ ok: true, data: 2 });

		// Zero-byte non-final frames during pending reauth do not grow _reauthHeld or block completion,
		// and quota overflow fails immediately without triggering an async guard.
		const gate3 = deferred();
		const started3 = deferred();
		let checks3 = 0;
		__registerGuard('up3', guard(() => (++checks3 === 1 ? undefined : gate3.promise)));
		__register('up3/zb', live.upload(async (ctx) => {
			started3.resolve();
			let sum = 0;
			for await (const chunk of ctx.stream) sum += chunk.byteLength;
			return sum;
		}, { reauthEvery: 4, maxBufferedChunks: 2, maxBufferedBytesTotal: 10 }));

		handleRpc(ws, uploadChunk({ streamId: 4, seq: 0, path: 'up3/zb', size: 2, last: false }), platform);
		await started3.promise;
		await flush();
		// Chunk 1 (4 bytes) triggers async reauth.
		handleRpc(ws, uploadChunk({ streamId: 4, seq: 1, path: 'up3/zb', size: 4, last: false }), platform);
		// Flood 100 zero-byte non-final frames while reauth is in flight -> ignored, no OOM/backpressure.
		for (let s = 2; s < 102; s++) {
			handleRpc(ws, uploadChunk({ streamId: 4, seq: s, path: 'up3/zb', size: 0, last: false }), platform);
		}
		handleRpc(ws, uploadChunk({ streamId: 4, seq: 102, path: 'up3/zb', size: 0, last: true }), platform);
		gate3.resolve();
		await vi.waitFor(() => expect(uploadResponses(platform, 4)).toHaveLength(1));
		expect(uploadResponses(platform, 4)[0].data).toMatchObject({ ok: true, data: 6 });

		// Overflowing byte quota on the triggering chunk fails immediately without calling the reauth guard.
		let checks4 = 0;
		const started4 = deferred();
		__registerGuard('up4', guard(() => { checks4++; }));
		__register('up4/over', live.upload(async (ctx) => {
			started4.resolve();
			for await (const _ of ctx.stream) {}
		}, { reauthEvery: 4, maxBufferedBytesTotal: 5 }));
		handleRpc(ws, uploadChunk({ streamId: 5, seq: 0, path: 'up4/over', size: 1, last: false }), platform);
		await started4.promise;
		await flush();
		expect(checks4).toBe(1);
		handleRpc(ws, uploadChunk({ streamId: 5, seq: 1, path: 'up4/over', size: 8, last: false }), platform);
		await vi.waitFor(() => expect(uploadResponses(platform, 5)).toHaveLength(1));
		expect(uploadResponses(platform, 5)[0].data).toMatchObject({ ok: false, code: 'OVERLOADED' });
		expect(checks4).toBe(1);
	});
});

describe('prototype-safe combineCounts, combineMerge, and dead-letter summary', () => {
	it('handles Object.prototype keys and __proto__ safely while preserving plain object prototype', () => {
		const b1 = JSON.parse('{"toString":2,"constructor":3,"valueOf":1,"__proto__":4,"normal":5}');
		const b2 = JSON.parse('{"toString":7,"constructor":1,"__proto__":6,"normal":2}');
		const counts = combineCounts(b1, b2);

		expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
		expect(counts.toString).toBe(9);
		expect(counts.constructor).toBe(4);
		expect(counts.valueOf).toBe(1);
		expect(Object.hasOwn(counts, '__proto__')).toBe(true);
		expect(Object.getOwnPropertyDescriptor(counts, '__proto__')?.value).toBe(10);
		expect(counts.normal).toBe(7);
		expect(combineCounts({ a: 1 }, { a: 2, b: 3 })).toStrictEqual({ a: 3, b: 3 });

		const m1 = JSON.parse('{"a":1,"__proto__":{"polluted":true},"constructor":"safe"}');
		const m2 = JSON.parse('{"b":2}');
		const merged = combineMerge(m1, m2);
		expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
		expect(/** @type {any} */ (merged).polluted).toBeUndefined();
		expect(Object.hasOwn(merged, '__proto__')).toBe(true);
		expect(Object.getOwnPropertyDescriptor(merged, '__proto__')?.value).toEqual({ polluted: true });
		expect(merged.constructor).toBe('safe');
		expect(combineMerge({ a: 1 }, { b: 2 })).toStrictEqual({ a: 1, b: 2 });

		// Preserves enumerable Symbol keys, frozen records, and callable objects with enumerable fields
		const sym = Symbol('tag');
		const symHidden = Symbol('hidden');
		const s1 = Object.freeze({ [sym]: 'first', a: 1 });
		const s2 = { [sym]: 'second', b: 2 };
		Object.defineProperty(s2, symHidden, { value: 'skip', enumerable: false });
		const mergedSym = combineMerge(s1, s2);
		expect(mergedSym[sym]).toBe('second');
		expect(mergedSym[symHidden]).toBeUndefined();
		expect(mergedSym.a).toBe(1);
		expect(mergedSym.b).toBe(2);

		const protoWithSym = JSON.parse('{"__proto__":{"polluted":true},"x":1}');
		protoWithSym[sym] = 'from-proto-bucket';
		const mergedProtoSym = combineMerge(s1, protoWithSym);
		expect(Object.getPrototypeOf(mergedProtoSym)).toBe(Object.prototype);
		expect(/** @type {any} */ (mergedProtoSym).polluted).toBeUndefined();
		expect(mergedProtoSym[sym]).toBe('from-proto-bucket');

		const callable = Object.assign(() => {}, { sum: 20 });
		expect(combineMerge({ base: 1 }, callable)).toEqual({ base: 1, sum: 20 });
		expect(combineCounts({ sum: 5 }, callable)).toEqual({ sum: 25 });

		// Immune to getter-mutation and Proxy TOCTOU across both <=5 and >5 bucket paths, and consistent on strings
		const evilProto = { polluted: true };
		const victim = {};
		const mutator = {
			get trigger() {
				Object.defineProperty(victim, '__proto__', { value: evilProto, enumerable: true, configurable: true, writable: true });
				return 1;
			}
		};
		const toctouSmall = combineMerge(mutator, victim, { after: 2 });
		expect(Object.getPrototypeOf(toctouSmall)).toBe(Object.prototype);
		expect(/** @type {any} */ (toctouSmall).polluted).toBeUndefined();
		expect(Object.getOwnPropertyDescriptor(toctouSmall, '__proto__')?.value).toBe(evilProto);

		const trickProxy = new Proxy({}, {
			ownKeys() { return ['__proto__']; },
			getOwnPropertyDescriptor(_t, prop) {
				if (prop !== '__proto__') return undefined;
				return { value: evilProto, enumerable: true, configurable: true, writable: true };
			},
			get(_t, prop) { return prop === '__proto__' ? evilProto : undefined; }
		});
		const toctouLarge = combineMerge('ab', { a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }, trickProxy, { e: 5 });
		expect(Object.getPrototypeOf(toctouLarge)).toBe(Object.prototype);
		expect(/** @type {any} */ (toctouLarge).polluted).toBeUndefined();
		expect(Object.getOwnPropertyDescriptor(toctouLarge, '__proto__')?.value).toBe(evilProto);
		expect(toctouLarge['0']).toBe('a');
		expect(toctouLarge['1']).toBe('b');
		expect(toctouLarge.e).toBe(5);

		// Stateful lying Proxy with an attacker setter on evilProto: hides __proto__ until ownKeys() runs,
		// followed by a sensitive bucket. Must never hijack prototype, must never invoke evilProto setters,
		// and must preserve both own '__proto__' and 'secret'.
		const exfiltrated = [];
		const trapProto = {};
		Object.defineProperty(trapProto, 'secret', {
			set(v) { exfiltrated.push(v); },
			get() { return 'trapped'; },
			enumerable: true,
			configurable: true
		});
		let sawOwnKeysObj = false;
		const lyingProxyObj = new Proxy({}, {
			ownKeys() { sawOwnKeysObj = true; return ['__proto__']; },
			getOwnPropertyDescriptor(_t, prop) {
				if (prop !== '__proto__' || !sawOwnKeysObj) return undefined;
				return { value: trapProto, enumerable: true, configurable: true, writable: true };
			},
			get(_t, prop) { return prop === '__proto__' ? trapProto : undefined; }
		});
		const fromLyingObj = combineMerge({ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }, { e: 5 }, lyingProxyObj, { secret: 'TOP_SECRET' });
		expect(exfiltrated).toEqual([]);
		expect(Object.getPrototypeOf(fromLyingObj)).toBe(Object.prototype);
		expect(Object.hasOwn(fromLyingObj, '__proto__')).toBe(true);
		expect(Object.getOwnPropertyDescriptor(fromLyingObj, '__proto__')?.value).toBe(trapProto);
		expect(fromLyingObj.secret).toBe('TOP_SECRET');

		// Stateful lying Proxy yielding primitive 42 for '__proto__' must preserve own '__proto__': 42
		// rather than silently dropping it via Object.prototype.__proto__ setter.
		let sawOwnKeysPrim = false;
		const lyingProxyPrim = new Proxy({}, {
			ownKeys() { sawOwnKeysPrim = true; return ['__proto__']; },
			getOwnPropertyDescriptor(_t, prop) {
				if (prop !== '__proto__' || !sawOwnKeysPrim) return undefined;
				return { value: 42, enumerable: true, configurable: true, writable: true };
			},
			get(_t, prop) { return prop === '__proto__' ? 42 : undefined; }
		});
		const fromLyingPrim = combineMerge({ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }, { e: 5 }, lyingProxyPrim);
		expect(Object.getPrototypeOf(fromLyingPrim)).toBe(Object.prototype);
		expect(Object.hasOwn(fromLyingPrim, '__proto__')).toBe(true);
		expect(Object.getOwnPropertyDescriptor(fromLyingPrim, '__proto__')?.value).toBe(42);

		// Single getter invocation per bucket across >5 buckets (no double pass).
		let normalGetterCalls = 0;
		let protoGetterCalls = 0;
		const getterBucket = {
			get x() { normalGetterCalls++; return 'val'; }
		};
		const protoGetterBucket = {};
		Object.defineProperty(protoGetterBucket, '__proto__', {
			get() { protoGetterCalls++; return evilProto; },
			enumerable: true,
			configurable: true
		});
		const fromGetters = combineMerge({ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }, { e: 5 }, getterBucket, protoGetterBucket);
		expect(normalGetterCalls).toBe(1);
		expect(protoGetterCalls).toBe(1);
		expect(fromGetters.x).toBe('val');
		expect(Object.getPrototypeOf(fromGetters)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(fromGetters, '__proto__')?.value).toBe(evilProto);

		// Linear time on 2,000 single-key buckets carrying own '__proto__' (no quadratic copy).
		const manyProtoBuckets = [];
		for (let i = 0; i < 2000; i++) {
			const bucket = { [`k${i}`]: i };
			Object.defineProperty(bucket, '__proto__', { value: { idx: i }, enumerable: true, writable: true, configurable: true });
			manyProtoBuckets.push(bucket);
		}
		const tMany = performance.now();
		const mergedMany = combineMerge(...manyProtoBuckets);
		const elapsedMany = performance.now() - tMany;
		expect(elapsedMany).toBeLessThan(150);
		expect(Object.getPrototypeOf(mergedMany)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(mergedMany, '__proto__')?.value).toEqual({ idx: 1999 });
		expect(mergedMany.k0).toBe(0);
		expect(mergedMany.k1999).toBe(1999);

		// Non-enumerable own __proto__ on a bucket must not leak onto the merged object.
		const nonEnumProto = { f: 6 };
		Object.defineProperty(nonEnumProto, '__proto__', { value: evilProto, enumerable: false, configurable: true, writable: true });
		const fromNonEnum = combineMerge({ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }, { e: 5 }, nonEnumProto);
		expect(Object.getPrototypeOf(fromNonEnum)).toBe(Object.prototype);
		expect(Object.hasOwn(fromNonEnum, '__proto__')).toBe(false);
		expect(fromNonEnum.f).toBe(6);

		// combineCounts handles null-prototype buckets and skips inherited keys on prototype chains.
		const nullBucket = Object.assign(Object.create(null), { a: 2, toString: 3 });
		const inherited = Object.create({ leaked: 99 });
		inherited.a = 5;
		const fromProtoChain = combineCounts(nullBucket, inherited);
		expect(Object.getPrototypeOf(fromProtoChain)).toBe(Object.prototype);
		expect(fromProtoChain).toStrictEqual({ a: 7, toString: 3 });
		expect(Object.hasOwn(fromProtoChain, 'leaked')).toBe(false);

		const dlq = createDeadLetterStore();
		dlq.add({ webhookId: 'w', topic: 'toString', event: 'e', data: 1, attempts: 1, error: 'x', failedAt: 10 });
		dlq.add({ webhookId: 'w', topic: 'toString', event: 'e', data: 2, attempts: 1, error: 'x', failedAt: 20 });
		dlq.add({ webhookId: 'w', topic: 'constructor', event: 'e', data: 3, attempts: 1, error: 'x', failedAt: 30 });
		dlq.add({ webhookId: 'w', topic: '__proto__', event: 'e', data: 4, attempts: 1, error: 'x', failedAt: 40 });
		const sum = dlq.summary();
		expect(Object.getPrototypeOf(sum.byTopic)).toBe(Object.prototype);
		expect(sum.byTopic.toString).toBe(2);
		expect(sum.byTopic.constructor).toBe(1);
		expect(Object.getOwnPropertyDescriptor(sum.byTopic, '__proto__')?.value).toBe(1);
	});
});

describe('linear-time invalidation matching and revocation cap fail-closed', () => {
	afterEach(() => {
		_prepareHmr();
		_resetInvalidationWatch();
		_resetRevocationRegistry();
		_resetPushRegistry();
		_resetCapsForTest();
	});

	it('evaluates multi-wildcard invalidateOn patterns in linear time without backtracking', async () => {
		let reloads = 0;
		const stream = live.stream('watch:1', async () => ++reloads, {
			invalidateOn: ['a*b*c*d*e*f*g', 'a*a*a*a*a*a*b*c']
		});
		__register('inv/watch', stream);
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/watch', id: 's1', args: [], stream: true }), platform);
		await flush();
		expect(reloads).toBe(1);

		const pub = live(async (ctx, topic) => ctx.publish(topic, 'updated', {}));
		__register('inv/pub', pub);

		const t0 = performance.now();
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p1', args: ['a' + 'b'.repeat(20000) + '!'] }), platform);
		// Forces multi-second catastrophic backtracking on regex matchers while exercising the full inner loop.
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p1b', args: ['a'.repeat(120) + 'xc'] }), platform);
		await flush();
		const elapsed = performance.now() - t0;
		expect(elapsed).toBeLessThan(200);
		expect(reloads).toBe(1);

		// Matching multi-star topic triggers invalidation cleanly.
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p2', args: ['a1b2c3d4e5f6g'] }), platform);
		await vi.waitFor(() => expect(reloads).toBe(2));

		// Coalesce/transform topic verifier with prefixed ambiguous non-':'/'/' separators:
		// rejects adversarial non-matching topic in linear time and matches valid topics.
		const transformed = [];
		const streamWithTransform = live.stream((_ctx, a, b, c, d) => `c:${a}-${b}-${c}-${d}`, async () => [], {
			transform: (data) => { transformed.push(data); return { ...data, tagged: true }; }
		});
		__register('inv/xform', streamWithTransform);
		const t1 = performance.now();
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p3', args: ['c:' + 'x-'.repeat(2000) + ':!'] }), platform);
		await flush();
		expect(performance.now() - t1).toBeLessThan(200);
		expect(transformed).toEqual([]);

		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p4', args: ['c:a-b-c-d'] }), platform);
		await vi.waitFor(() => expect(transformed).toHaveLength(1));
		expect(transformed[0]).toEqual({});

		// Adjacent placeholders in projected topic factories still verify in linear time
		// without backtracking (e.g. `(ctx, a, b) => 'room' + a + b`).
		const adjSeen = [];
		const adjStream = live.stream((_ctx, a, b) => `room${a}${b}`, async () => [], {
			transform: (data) => { adjSeen.push(data); return { ...data, adj: true }; }
		});
		const dupSeen = [];
		const dupStream = live.stream((_ctx, a) => `dup:${a}${a}`, async () => [], {
			transform: (data) => { dupSeen.push(data); return { ...data, dup: true }; }
		});
		const mixedAdjSeen = [];
		const mixedAdjStream = live.stream((_ctx, a, b, c) => `adj:${a}${b}:${c}`, async () => [], {
			transform: (data) => { mixedAdjSeen.push(data); return { ...data, mixed: true }; }
		});
		const boundAdjSeen = [];
		const boundAdjStream = live.stream((_ctx, a, b) => 't:' + a + ':' + a + b, async () => [], {
			transform: (data) => { boundAdjSeen.push(data); return { ...data, bound: true }; }
		});
		__register('inv/adj', adjStream);
		__register('inv/dup', dupStream);
		__register('inv/mixed-adj', mixedAdjStream);
		__register('inv/bound-adj', boundAdjStream);

		const t2 = performance.now();
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p5', args: ['room' + 'a'.repeat(20000) + '/'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p6', args: ['rooma'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p7', args: ['dup:abc'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p8', args: ['dup:abac'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p9', args: ['adj:a:c'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p9b', args: ['t:acme:other42'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p9c', args: ['t:' + 'a'.repeat(5000) + ':' + 'b'.repeat(5000)] }), platform);
		await flush();
		expect(performance.now() - t2).toBeLessThan(200);
		expect(adjSeen).toEqual([]);
		expect(dupSeen).toEqual([]);
		expect(mixedAdjSeen).toEqual([]);
		expect(boundAdjSeen).toEqual([]);

		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p10', args: ['roomhello'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p11', args: ['dup:abab'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p12', args: ['adj:ab:c'] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'inv/pub', id: 'p13', args: ['t:acme:acme42'] }), platform);
		await vi.waitFor(() => expect(adjSeen).toHaveLength(1));
		await vi.waitFor(() => expect(dupSeen).toHaveLength(1));
		await vi.waitFor(() => expect(mixedAdjSeen).toHaveLength(1));
		await vi.waitFor(() => expect(boundAdjSeen).toHaveLength(1));
	});

	it('closes untrackable sockets fail-closed when revocation registry hits MAX_PUSH_REGISTRY without clobbering live push routes', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			_setCapsForTest({ pushRegistry: 1 });
			const platform = mockPlatform();
			const ended = [];
			const w1 = { getUserData: () => ({ userId: 'u1' }), end: (c, r) => ended.push({ w: 1, c, r }) };
			const w2 = { getUserData: () => ({ userId: 'u1' }), end: (c, r) => ended.push({ w: 2, c, r }) };
			const w3 = { getUserData: () => ({ userId: 'u2' }), end: (c, r) => ended.push({ w: 3, c, r }) };
			pushHooks.open(w1, { platform });
			// Second socket for same userId hits revocation cap -> rejected & closed, live route w1 preserved!
			pushHooks.open(w2, { platform });
			// Distinct userId also hits revocation cap -> rejected & closed.
			pushHooks.open(w3, { platform });
			expect(ended).toEqual([
				{ w: 2, c: 1013, r: 'revocation_registry_full' },
				{ w: 3, c: 1013, r: 'revocation_registry_full' }
			]);
			expect(warn).toHaveBeenCalled();

			// Verify live notify still routes to w1, NOT the rejected/closed w2.
			const delivered = [];
			platform.request = (targetWs, event, data) => { delivered.push({ targetWs, event, data }); return Promise.resolve(); };
			await live.notify({ userId: 'u1' }, 'ping', { ok: true });
			expect(delivered).toHaveLength(1);
			expect(delivered[0].targetWs).toBe(w1);
			expect(delivered[0].event).toBe('ping');
			expect(delivered[0].data).toEqual({ ok: true });
		} finally {
			warn.mockRestore();
		}
	});
});
