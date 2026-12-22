import { afterEach, expect, it, vi } from 'vitest';
import { live, _prepareHmr, _resetIdempotencyStore, _resetLock, _resetRateLimits } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

let env;
afterEach(() => {
	env?.cleanup();
	env = null;
	_prepareHmr();
	_resetLock();
	_resetRateLimits();
	_resetIdempotencyStore();
});

const closed = { guard() {}, success() {}, failure() {} };
const anything = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };
const runNow = { withLock: vi.fn(async (_key, run) => run()) };

it.each([
	['live.lock', fn => live.lock('board', fn)],
	['live.lock with a key function', fn => live.lock(() => 'board', fn)],
	['live.lock with a deadline', fn => live.lock({ key: 'board', maxExecutionMs: 5000 }, fn)],
	['live.lock with its own lock', fn => live.lock({ key: 'board', lock: runNow }, fn)],
	['live.idempotent', fn => live.idempotent({}, fn)],
	['live.idempotent with a key', fn => live.idempotent({ keyFrom: ctx => 'board:' + ctx.user.id }, fn)],
	['live.rateLimit', fn => live.rateLimit({ points: 1, window: 600_000 }, fn)],
	['all three', fn => live.rateLimit({ points: 1, window: 600_000 }, live.idempotent({ keyFrom: () => 'board' }, live.lock('board', fn)))],
	['live.validated around live.rateLimit', fn => live.validated(anything, live.rateLimit({ points: 1, window: 600_000 }, fn))],
	['live.breaker and live.validated around live.idempotent', fn => live.breaker({ breaker: closed }, live.validated(anything, live.idempotent({ keyFrom: ctx => ctx.user.id }, fn)))],
	['live.lock around the others', fn => live.lock('board', live.rateLimit({ points: 1, window: 600_000 }, live.idempotent({ keyFrom: ctx => ctx.user.id }, fn)))]
])('recomputes a derived stream with fixed sources through %s', async (_name, wrap) => {
	let score = 1;
	const compute = vi.fn(async () => score);
	env = createTestEnv();
	env.register('game', { board: live.derived(['scores'], wrap(compute)) });
	const board = env.connect({ id: 'ada' }).subscribe('game/board');
	await board.waitFor(value => value === 1);
	for (score = 2; score < 5; score++) {
		env.platform.publish('scores', 'set', score);
		await board.waitFor(value => value === score);
	}
	expect(compute).toHaveBeenCalledTimes(4);
});

it.each([
	['live.validated', fn => fn],
	['live.validated inside live.breaker', fn => live.breaker({ breaker: closed }, fn)]
])('gives a recompute the defaults of %s', async (_name, wrap) => {
	const all = { '~standard': { version: 1, vendor: 'test', validate: (value = 'all') => ({ value }) } };
	const compute = vi.fn(async (_ctx, which) => which);
	env = createTestEnv();
	env.register('game', { board: live.derived(['scores'], wrap(live.validated(all, live.rateLimit({ points: 1, window: 600_000 }, compute)))) });
	env.platform.publish('scores', 'set', 1);
	await expect.poll(() => compute.mock.calls).toEqual([[undefined, 'all']]);
});

it.each([
	['live.lock', fn => live.lock('board', fn)],
	['live.lock around live.idempotent', fn => live.lock('board', live.idempotent({}, fn))]
])('does not run a recompute next to another holder of its lock with %s', async (_name, wrap) => {
	const running = [];
	let open = 0, most = 0;
	const compute = async () => {
		most = Math.max(most, ++open);
		const gate = Promise.withResolvers();
		running.push(gate);
		await gate.promise;
		open--;
		return running.length;
	};
	env = createTestEnv();
	env.register('game', {
		board: live.derived(['scores'], wrap(compute)),
		rebuild: live.lock('board', compute)
	});
	env.platform.publish('scores', 'set', 1);
	const rebuilt = env.connect({ id: 'ada' }).call('game/rebuild');
	await expect.poll(() => running.length).toBe(1);
	running[0].resolve();
	await expect.poll(() => running.length).toBe(2);
	running[1].resolve();
	expect(await rebuilt).toBe(2);
	expect(most).toBe(1);
});

it.each([
	['live.rateLimit', fn => live.rateLimit({ points: 1, window: 600_000 }, fn)],
	['live.idempotent', fn => live.idempotent({ keyFrom: ctx => ctx.user.id }, fn)]
])('does not let application code skip %s by leaving out the context', async (_name, wrap) => {
	const run = vi.fn();
	await expect(wrap(run)()).rejects.toThrow(TypeError);
	expect(run).not.toHaveBeenCalled();
});

it('still limits how often a viewer loads the stream', async () => {
	env = createTestEnv();
	env.register('game', { board: live.derived(['scores'], live.rateLimit({ points: 1, window: 600_000 }, async () => 1)) });
	const ada = env.connect({ id: 'ada' });
	await ada.subscribe('game/board').waitFor(value => value === 1);
	const again = env.connect({ id: 'ada' }).subscribe('game/board');
	await expect.poll(() => again.error?.code).toBe('RATE_LIMITED');
});
