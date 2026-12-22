import { AsyncLocalStorage } from 'node:async_hooks';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, realtime, setOperationalEventSink, __registerEffect, _prepareHmr } from '../src/server.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { _throttles } from '../src/server/publish-helpers.js';
import { mockPlatform } from './helpers/mock-platform.js';

const context = (platform) => _buildCtx(null, null, platform, _getCtxHelpers(platform), null);

describe('ctx.publishThrottled', () => {
	let platform, ctx, sent;
	beforeEach(() => {
		vi.useFakeTimers();
		platform = mockPlatform();
		sent = [];
		const publish = platform.publish;
		platform.publish = (topic, event, data, options) => {
			sent.push({ at: Date.now(), data });
			return publish(topic, event, data, options);
		};
		ctx = context(platform);
	});
	afterEach(() => {
		setOperationalEventSink(null);
		_prepareHmr();
		vi.useRealTimers();
	});

	it.each([[17, 59], [33, 31]])('sends at most once per interval when called every %i ms', async (every, calls) => {
		let last = 0;
		for (let i = 0; i < calls; i++) {
			ctx.publishThrottled('cursors', 'update', last = i + 1, 50);
			if (i === 0) expect(sent).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(every);
		}
		await vi.advanceTimersByTimeAsync(100);
		expect(sent.length).toBeLessThanOrEqual(21);
		expect(sent.length).toBeGreaterThan(18);
		for (let i = 1; i < sent.length; i++) expect(sent[i].at - sent[i - 1].at).toBeGreaterThanOrEqual(50);
		expect(sent.at(-1).data).toBe(last);
		expect(_throttles.size).toBe(0);
	});

	it('keeps the interval after a send that fails, and holds undefined like any value', async () => {
		const failed = [];
		setOperationalEventSink((record) => { if (record.event === 'publish.deferred.failed') failed.push(record); });
		ctx.publishThrottled('cursors', 'update', 1, 50);
		ctx.publishThrottled('cursors', 'update', 2, 50);
		const publish = platform.publish;
		platform.publish = () => { throw new Error('refused'); };
		await vi.advanceTimersByTimeAsync(50);
		platform.publish = publish;
		expect(failed).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(10);
		ctx.publishThrottled('cursors', 'update', undefined, 50);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(40);
		expect(sent.map((item) => item.data)).toEqual([1, undefined]);
	});

	it('takes the interval and the platform of the last call', async () => {
		const other = mockPlatform();
		const moved = [];
		other.publish = (_topic, _event, data) => { moved.push(data); return true; };
		ctx.publishThrottled('cursors', 'update', 1, 50);
		ctx.publishThrottled('cursors', 'update', 2, 50);
		context(other).publishThrottled('cursors', 'update', 3, 200);
		await vi.advanceTimersByTimeAsync(50);
		ctx.publishThrottled('cursors', 'update', 4, 200);
		await vi.advanceTimersByTimeAsync(190);
		expect([sent.map((item) => item.data), moved]).toEqual([[1], [3]]);
		await vi.advanceTimersByTimeAsync(10);
		expect(sent.map((item) => item.data)).toEqual([1, 4]);
	});

	it('sends in the async context of a call from the same interval', async () => {
		const request = new AsyncLocalStorage();
		const seen = [];
		const publish = platform.publish;
		platform.publish = (...args) => { seen.push(request.getStore()); return publish(...args); };
		for (let i = 0; i < 6; i++) {
			request.run(i, () => ctx.publishThrottled('cursors', 'update', i, 50));
			await vi.advanceTimersByTimeAsync(25);
		}
		await vi.advanceTimersByTimeAsync(100);
		expect(seen).toEqual([0, 1, 2, 4]);
	});

	it('accepts an interval of 0 without a development warning', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			ctx.publishThrottled('cursors', 'update', 1, 0);
			ctx.publishDebounced('cursors', 'update', 1, 0);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

describe('a delay that no timer can hold', () => {
	const ctx = context(mockPlatform());
	const refused = expect.objectContaining({ code: 'INVALID_ARG' });

	it.each([2147483648, Infinity, -1, NaN, '50', undefined, null])('is refused: %s', (ms) => {
		expect(() => ctx.publishThrottled('a', 'b', 1, ms)).toThrow(refused);
		expect(() => ctx.publishDebounced('a', 'b', 1, ms)).toThrow(refused);
		expect(() => ctx.skip('a', ms)).toThrow(refused);
	});

	it('leaves the limits usable', () => {
		vi.useFakeTimers();
		try {
			for (const ms of [0, 2147483647]) {
				ctx.publishThrottled('limit' + ms, 'b', 1, ms);
				ctx.publishDebounced('limit' + ms, 'b', 1, ms);
			}
			expect(ctx.skip('limit', 2147483647)).toBe(false);
			expect(ctx.skip('limit', 2147483647)).toBe(true);
		} finally {
			_prepareHmr();
			vi.useRealTimers();
		}
	});

	const outbound = (config) => live.webhooks.outbound(['orders'], { url: 'https://example.com/hook', ...config });

	it.each([
		{ timeoutMs: 0 }, { timeoutMs: Infinity }, { callbackTimeoutMs: 2147483648 }, { callbackTimeoutMs: '1' },
		{ retry: { initialDelayMs: -1 } }, { retry: { maxDelayMs: 2147483648 } }
	])('is refused when an outbound webhook is declared: %j', (config) => {
		expect(() => outbound(config)).toThrow('must be a number from');
	});

	it('accepts the limits of an outbound webhook', () => {
		outbound({ timeoutMs: 1, callbackTimeoutMs: 2147483647, retry: { initialDelayMs: 0, maxDelayMs: 2147483647 } });
	});
});

it('starts a chain of its own with each held value', async () => {
	const server = await createTestServer({ handler: realtime() });
	const ctx = context(server.platform);
	let runs = 0;
	try {
		__registerEffect('m/again', live.effect(['again'], async () => {
			if (++runs === 15) return;
			ctx.publishThrottled('again', 'set', runs, 2);
			ctx.publishThrottled('again', 'set', runs, 2);
			// The timer fires while this call still runs.
			await new Promise((resolve) => setTimeout(resolve, 20));
		}, { maxConcurrent: 100 }));
		server.platform.publish('again', 'set', 0);
		await expect.poll(() => runs, { timeout: 10_000 }).toBe(15);
	} finally {
		_prepareHmr();
		await server.close();
	}
});

it('gives a second client at most one value per interval on a real server', async () => {
	const server = await createTestServer({ handler: {} });
	const socket = new WebSocket(server.wsUrl);
	const got = [];
	try {
		await new Promise((resolve) => { socket.onopen = resolve; });
		socket.onmessage = ({ data }) => {
			const frame = JSON.parse(data);
			if (frame.topic === 'cursors') got.push({ at: performance.now(), n: frame.data });
		};
		socket.send(JSON.stringify({ type: 'subscribe', topic: 'cursors' }));
		await expect.poll(() => server.platform.subscribers('cursors')).toBe(1);
		const ctx = context(server.platform);
		const sent = [];
		const publish = server.platform.publish;
		server.platform.publish = (...args) => { sent.push(performance.now()); return publish(...args); };
		const started = performance.now();
		let n = 0;
		while (performance.now() - started < 2000) {
			ctx.publishThrottled('cursors', 'update', ++n, 50);
			await new Promise((resolve) => setTimeout(resolve, 16));
		}
		await expect.poll(() => got.at(-1)?.n).toBe(n);
		expect(got.length).toBeLessThanOrEqual(42);
		for (let i = 1; i < sent.length; i++) expect(sent[i] - sent[i - 1]).toBeGreaterThan(48);
	} finally {
		socket.close();
		await server.close();
	}
});
