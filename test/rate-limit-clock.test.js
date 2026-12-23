// The stored clock of the runtime moves once a second. A limit that read it saw
// all calls of a second at one instant and refused callers who stayed below it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, _resetRateLimits } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

let elapsed, env, client;
beforeEach(() => {
	elapsed = 0;
	// The stored clock does not move on a full second.
	setRuntimeEnv({ clock: { now: () => 1_000_300 + Math.floor(elapsed / 1000) * 1000, wallEpoch: () => 1_000_800.5 + elapsed } });
	env = createTestEnv();
	client = env.connect({ id: 'alice' });
});
afterEach(() => { env.cleanup(); _resetRateLimits(); resetRuntimeEnv(); });

const ways = {
	'live.rateLimit': rule => env.register('chat', { send: live.rateLimit(rule, async () => 'ok') }),
	'live.rateLimits': rule => { live.rateLimits({ overrides: { 'chat/send': rule } }); env.register('chat', { send: live(async () => 'ok') }); }
};
/** @returns {Promise<number>} the wait in ms, or 0 for a call that got through */
const ask = () => client.call('chat/send').then(() => 0, error => { expect(error.code).toBe('RATE_LIMITED'); return error.retryAfter; });

describe.each(Object.entries(ways))('%s', (_name, declare) => {
	it.each([[5, 1000, 250], [10, 1000, 125], [3, 500, 200], [5, 5000, 1250]])('lets a caller through who stays below %d calls in %d ms: one every %d ms', async (points, window, every) => {
		declare({ points, window });
		for (; elapsed < 20_000; elapsed += every) expect(await ask()).toBe(0);
	});

	it.each([[3, 500], [5, 1000], [5, 2000], [20, 10_000]])('lets %d calls in %d ms through at full speed, no more and no less', async (points, window) => {
		declare({ points, window });
		const times = [];
		for (; elapsed < 30_000; elapsed += 10) if (await ask() === 0) times.push(elapsed);
		expect(times.length).toBeGreaterThanOrEqual(points * 30_000 / window);
		expect(times.length).toBeLessThanOrEqual(points * (30_000 / window + 1));
	});

	it.each([[5, 1000, 0.3], [5, 1000, 1], [5, 2000, 1], [3, 500, 0.3], [1, 333, 1], [2.5, 1000, 1], [0.4, 600, 1]])('lets a caller back in after the named wait and no earlier: %d calls in %d ms, %d ms apart', async (points, window, apart) => {
		declare({ points, window });
		for (let round = 0; round < 20; round++) {
			let wait = 0;
			for (let i = 0; i <= points + 1 && !(wait = await ask()); i++) elapsed += apart;
			expect(wait).toBeGreaterThan(0);
			expect(Number.isInteger(wait)).toBe(true);
			elapsed += wait - 1;
			// A refused call does not count.
			const early = await ask();
			if (early !== 0) { expect(early).toBe(1); elapsed++; expect(await ask()).toBe(0); }
			else expect(apart).not.toBe(1);
		}
	});
});

it('keeps the budget when the system time is set back, and does not wait for the old time', async () => {
	ways['live.rateLimit']({ points: 1, window: 1000 });
	expect(await ask()).toBe(0);
	elapsed = -7_200_000;
	const wait = await ask();
	expect(wait).toBeGreaterThan(0);
	expect(wait).toBeLessThanOrEqual(1001);
	elapsed += wait;
	expect(await ask()).toBe(0);
});

it.each([['before', true], ['after', false]])('follows the fake timers of an application test, installed %s the import', async (_label, first) => {
	vi.resetModules();
	resetRuntimeEnv();
	if (first) vi.useFakeTimers();
	const server = await import('../src/server.js'), { createTestEnv: createEnv } = await import('../src/testing.js');
	if (!first) vi.useFakeTimers();
	const own = createEnv();
	try {
		own.register('chat', { send: server.live.rateLimit({ points: 1, window: 60_000 }, async () => 'ok') });
		const alice = own.connect({ id: 'alice' });
		expect(await alice.call('chat/send')).toBe('ok');
		await expect(alice.call('chat/send')).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 60_001 });
		vi.advanceTimersByTime(60_001);
		expect(await alice.call('chat/send')).toBe('ok');
	} finally { own.cleanup(); vi.useRealTimers(); }
});
