import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { _parseCron, _cronFieldMatch, _cronDateParts } from '../src/server/cron.js';
import { live, __registerCron, setCronPlatform, configureCron, _clearCron } from '../src/server.js';
import { _restoreCronEntry } from '../src/server/cron-engine.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { _resetLazy } from '../src/server/lazy.js';
import { _lazyQueue, cronRegistry } from '../src/server/state.js';

function matchedValues(expr, fieldIdx, lo, hi) {
	const fields = _parseCron(expr);
	const matcher = fields[fieldIdx];
	const out = [];
	for (let v = lo; v <= hi; v++) {
		if (_cronFieldMatch(matcher, v)) out.push(v);
	}
	return out;
}

describe('cron field parsing and Sunday normalization', () => {
	it('normalizes weekday 7 to Sunday (0) for single values, lists, ranges, and stepped ranges', () => {
		expect(matchedValues('0 0 * * 7', 4, 0, 6)).toEqual([0]);
		expect(matchedValues('0 0 * * 0', 4, 0, 6)).toEqual([0]);
		expect(matchedValues('0 0 * * 00', 4, 0, 6)).toEqual([0]);
		expect(matchedValues('0 0 * * 07', 4, 0, 6)).toEqual([0]);
		expect(matchedValues('0 0 * * 5-7', 4, 0, 6)).toEqual([0, 5, 6]);
		expect(matchedValues('0 0 * * 7-7', 4, 0, 6)).toEqual([0]);
		expect(matchedValues('0 0 * * 1,7', 4, 0, 6)).toEqual([0, 1]);
		expect(matchedValues('0 0 * * 0-7/2', 4, 0, 6)).toEqual([0, 2, 4, 6]);
		expect(matchedValues('0 0 * * 1-7/2', 4, 0, 6)).toEqual([0, 1, 3, 5]);
		expect(matchedValues('0 0 * * 6-7/2', 4, 0, 6)).toEqual([6]);
		expect(matchedValues('0 0 * * 7/2', 4, 0, 6)).toEqual([0, 2, 4, 6]);
		expect(matchedValues('0 0 * * 5/2', 4, 0, 6)).toEqual([5]);
	});

	it('iterates wildcard weekday steps over 0..6 rather than 0..7', () => {
		expect(matchedValues('0 0 * * */2', 4, 0, 6)).toEqual([0, 2, 4, 6]);
		expect(matchedValues('0 0 * * */3', 4, 0, 6)).toEqual([0, 3, 6]);
		expect(matchedValues('0 0 * * */5', 4, 0, 6)).toEqual([0, 5]);
		expect(matchedValues('0 0 * * */7', 4, 0, 6)).toEqual([0]);
	});

	it('parses combined lists, ranges, steps, leading zeros, and 1-based day/month steps', () => {
		expect(matchedValues('1-5/2 * * * *', 0, 0, 59)).toEqual([1, 3, 5]);
		expect(matchedValues('1-5/02 * * * *', 0, 0, 59)).toEqual([1, 3, 5]);
		expect(matchedValues('*/01 * * * *', 0, 0, 59)).toHaveLength(60);
		expect(matchedValues('0-0 * * * *', 0, 0, 59)).toEqual([0]);
		expect(matchedValues('1-3,5-7 * * * *', 0, 0, 59)).toEqual([1, 2, 3, 5, 6, 7]);
		expect(matchedValues('*/15,7 * * * *', 0, 0, 59)).toEqual([0, 7, 15, 30, 45]);
		expect(matchedValues('*/5,10 * * * *', 0, 0, 59)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
		expect(matchedValues('5/15 * * * *', 0, 0, 59)).toEqual([5, 20, 35, 50]);
		expect(matchedValues('1-3/2,10-14/2,59 * * * *', 0, 0, 59)).toEqual([1, 3, 10, 12, 14, 59]);
		expect(matchedValues('*,10 * * * *', 0, 0, 59)).toHaveLength(60);

		// 1-based day-of-month and month steps start at 1 (or explicit N).
		expect(matchedValues('0 0 */10 * *', 2, 1, 31)).toEqual([1, 11, 21, 31]);
		expect(matchedValues('0 0 */2 * *', 2, 1, 31)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]);
		expect(matchedValues('0 0 1/2 * *', 2, 1, 31)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]);
		expect(matchedValues('0 0 31/2 * *', 2, 1, 31)).toEqual([31]);
		expect(matchedValues('0 0 1 */3 *', 3, 1, 12)).toEqual([1, 4, 7, 10]);
		expect(matchedValues('0 0 1 */4 *', 3, 1, 12)).toEqual([1, 5, 9]);
		expect(matchedValues('0 0 1 12/3 *', 3, 1, 12)).toEqual([12]);
	});

	it('rejects malformed tokens, trailing garbage, empty list items, and out-of-range values', () => {
		const invalid = [
			'5abc * * * *',
			'1-5abc * * * *',
			'1-5-7 * * * *',
			'5-1 * * * *',
			'*/0 * * * *',
			'*/-2 * * * *',
			'*/2abc * * * *',
			'*/2/3 * * * *',
			'1-5/ * * * *',
			'/5 * * * *',
			'1-/2 * * * *',
			'-5/2 * * * *',
			'*-5 * * * *',
			'5-* * * * *',
			'1,,2 * * * *',
			',1 * * * *',
			'1, * * * *',
			'*,bad * * * *',
			'1e2 * * * *',
			'Infinity * * * *',
			'99999999999999999999999 * * * *',
			'60 * * * *',
			'-1 * * * *',
			'+5 * * * *',
			'1.5 * * * *',
			'0 24 * * *',
			'0 0 0 * *',
			'0 0 32 * *',
			'0 0 * 0 *',
			'0 0 * 13 *',
			'0 0 * * 8',
			'0 0 * * -1',
			'* * * *',
			'* * * * * * *',
			'   ',
			''
		];
		for (const expr of invalid) {
			expect(() => _parseCron(expr), `expected '${expr}' to throw`).toThrow(/Invalid cron/);
		}
		expect(() => _parseCron(/** @type {any} */ (null))).toThrow(/Invalid cron/);
	});

	it('preserves DOM+DOW AND semantics (first Monday of the month)', () => {
		const fields = _parseCron('0 9 1-7 * 1');
		const matches = (iso) => {
			const p = _cronDateParts(Date.parse(iso), 'UTC');
			return _cronFieldMatch(fields[0], p.minute)
				&& _cronFieldMatch(fields[1], p.hour)
				&& _cronFieldMatch(fields[2], p.day)
				&& _cronFieldMatch(fields[3], p.month)
				&& _cronFieldMatch(fields[4], p.weekday);
		};
		expect(matches('2026-06-01T09:00:00Z')).toBe(true);
		expect(matches('2026-06-02T09:00:00Z')).toBe(false);
		expect(matches('2026-06-08T09:00:00Z')).toBe(false);
	});
});

describe('cron DST fall-back deduplication and Sunday=7 firing', () => {
	let wall, timers;

	function installZoneClock(tz, startMs) {
		wall = startMs;
		timers = new Map();
		const arm = (callback, delay, interval = false) => {
			const handle = { callback, due: wall + delay, delay, interval, unref() {} };
			timers.set(handle, handle);
			return handle;
		};
		setRuntimeEnv({
			tz,
			clock: { wallEpoch: () => wall, now: () => wall, monotonic: () => wall },
			timers: {
				set: (fn, ms) => arm(fn, ms),
				clear: h => timers.delete(h),
				setInterval: (fn, ms) => arm(fn, ms, true),
				clearInterval: h => timers.delete(h)
			}
		});
	}

	async function flush() {
		for (let i = 0; i < 12; i++) await Promise.resolve();
	}

	async function stepTo(targetMs) {
		while (true) {
			const next = [...timers.values()].sort((a, b) => a.due - b.due)[0];
			if (!next || next.due > targetMs) break;
			wall = next.due;
			if (next.interval) next.due = wall + next.delay;
			else timers.delete(next);
			await next.callback();
			await flush();
		}
		wall = targetMs;
	}

	beforeEach(() => {
		_clearCron();
		configureCron({ leader: null });
		_resetLazy();
		_lazyQueue.length = 0;
		setCronPlatform({ publish() {} });
	});

	afterEach(() => {
		configureCron({ leader: null });
		_clearCron();
		_lazyQueue.length = 0;
		_resetLazy();
		resetRuntimeEnv();
	});

	it('fires Sunday=7 schedules on real Sundays', async () => {
		installZoneClock('UTC', Date.UTC(2026, 10, 1, 0, 59, 0));
		const calls = [];
		__registerCron('jobs/sunday7', live.cron('0 1 * * 7', 'cron:sun7', () => { calls.push(wall); }));
		await stepTo(Date.UTC(2026, 10, 1, 1, 5, 0));
		expect(calls).toEqual([Date.UTC(2026, 10, 1, 1, 0, 0)]);
	});

	it('deduplicates fixed-hour schedules during America/New_York DST fall-back without blocking wildcard-hour jobs', async () => {
		// America/New_York falls back on 2026-11-01:
		// 05:00..05:59 UTC = 01:00..01:59 EDT
		// 06:00..06:59 UTC = 01:00..01:59 EST (repeated wall hour)
		installZoneClock('America/New_York', Date.UTC(2026, 10, 1, 4, 59, 0));

		const fixedSingle = [];
		const fixedList = [];
		const fixedQuarter = [];
		const everyMinute = [];
		const everyFive = [];
		const everyHourStar = [];
		const everyHourStep = [];
		const everyHourRange = [];

		__registerCron('jobs/fixed-single', live.cron('30 1 * * *', 'cron:fixed-single', () => { fixedSingle.push(wall); }));
		__registerCron('jobs/fixed-list', live.cron('0 1,13 * * *', 'cron:fixed-list', () => { fixedList.push(wall); }));
		__registerCron('jobs/fixed-quarter', live.cron('*/15 1 * * *', 'cron:fixed-quarter', () => { fixedQuarter.push(wall); }));
		__registerCron('jobs/every-minute', live.cron('* * * * *', 'cron:every-minute', () => { everyMinute.push(wall); }));
		__registerCron('jobs/every-five', live.cron('*/5 * * * *', 'cron:every-five', () => { everyFive.push(wall); }));
		__registerCron('jobs/every-hour-star', live.cron('0 * * * *', 'cron:every-hour-star', () => { everyHourStar.push(wall); }));
		__registerCron('jobs/every-hour-step', live.cron('0 */1 * * *', 'cron:every-hour-step', () => { everyHourStep.push(wall); }));
		__registerCron('jobs/every-hour-range', live.cron('0 0-23 * * *', 'cron:every-hour-range', () => { everyHourRange.push(wall); }));

		await stepTo(Date.UTC(2026, 10, 1, 7, 5, 0));

		// Fixed-hour schedules fire once in EDT and skip the repeated EST wall time.
		expect(fixedSingle).toEqual([Date.UTC(2026, 10, 1, 5, 30, 0)]);
		expect(fixedList).toEqual([Date.UTC(2026, 10, 1, 5, 0, 0)]);
		expect(fixedQuarter).toEqual([
			Date.UTC(2026, 10, 1, 5, 0, 0),
			Date.UTC(2026, 10, 1, 5, 15, 0),
			Date.UTC(2026, 10, 1, 5, 30, 0),
			Date.UTC(2026, 10, 1, 5, 45, 0)
		]);

		// Wildcard-hour / every-hour schedules fire continuously across both 1 AM hours.
		const inOverlap = (t) => t >= Date.UTC(2026, 10, 1, 5, 0, 0) && t < Date.UTC(2026, 10, 1, 7, 0, 0);
		expect(everyMinute.filter(inOverlap)).toHaveLength(120);
		expect(everyFive.filter(inOverlap)).toHaveLength(24);
		const expectedHourly = [
			Date.UTC(2026, 10, 1, 5, 0, 0),
			Date.UTC(2026, 10, 1, 6, 0, 0),
			Date.UTC(2026, 10, 1, 7, 0, 0)
		];
		expect(everyHourStar).toEqual(expectedHourly);
		expect(everyHourStep).toEqual(expectedHourly);
		expect(everyHourRange).toEqual(expectedHourly);

		// Next day at 01:30 EST (2026-11-02T06:30:00Z) fires normally.
		wall = Date.UTC(2026, 10, 2, 6, 29, 0);
		const next = [...timers.values()].sort((a, b) => a.due - b.due)[0];
		next.due = Date.UTC(2026, 10, 2, 6, 30, 0);
		await stepTo(Date.UTC(2026, 10, 2, 6, 31, 0));
		expect(fixedSingle).toEqual([
			Date.UTC(2026, 10, 1, 5, 30, 0),
			Date.UTC(2026, 10, 2, 6, 30, 0)
		]);
	});

	it('deduplicates even-hour, 6-field, HMR-reloaded, and leader-failover schedules across Europe/Berlin fall-back', async () => {
		// Europe/Berlin falls back on 2026-10-25:
		// 00:00..00:59 UTC = 02:00..02:59 CEST
		// 01:00..01:59 UTC = 02:00..02:59 CET
		installZoneClock('Europe/Berlin', Date.UTC(2026, 9, 24, 23, 59, 0));

		const evenHours = [];
		const sixField = [];
		const hmrJob = [];

		const registerHmr = () => __registerCron('jobs/hmr', live.cron('30 2 * * *', 'cron:hmr', () => { hmrJob.push(wall); }));
		__registerCron('jobs/even', live.cron('0 */2 * * *', 'cron:even', () => { evenHours.push(wall); }));
		__registerCron('jobs/six', live.cron('0,30 30 2 * * *', 'cron:six', () => { sixField.push(wall); }));
		registerHmr();

		await stepTo(Date.UTC(2026, 9, 25, 0, 31, 0));
		expect(evenHours).toEqual([Date.UTC(2026, 9, 25, 0, 0, 0)]);
		expect(sixField).toEqual([
			Date.UTC(2026, 9, 25, 0, 30, 0),
			Date.UTC(2026, 9, 25, 0, 30, 30)
		]);
		expect(hmrJob).toEqual([Date.UTC(2026, 9, 25, 0, 30, 0)]);

		// Simulate HMR reload at 00:45 UTC (15 minutes after 02:30 CEST, before 02:30 CET).
		wall = Date.UTC(2026, 9, 25, 0, 45, 0);
		_clearCron({ preserveSlots: true });
		registerHmr();
		__registerCron('jobs/even', live.cron('0 */2 * * *', 'cron:even', () => { evenHours.push(wall); }));
		__registerCron('jobs/six', live.cron('0,30 30 2 * * *', 'cron:six', () => { sixField.push(wall); }));

		// Advance past 02:30 CET (01:30 UTC): none of the three fixed-hour jobs repeat.
		await stepTo(Date.UTC(2026, 9, 25, 1, 31, 0));
		expect(evenHours).toEqual([Date.UTC(2026, 9, 25, 0, 0, 0)]);
		expect(sixField).toHaveLength(2);
		expect(hmrJob).toHaveLength(1);

		// Follower observes 02:00 CEST (00:00 UTC), then becomes leader at 00:30 UTC -> skips 02:00 CET (01:00 UTC).
		_clearCron();
		installZoneClock('Europe/Berlin', Date.UTC(2026, 9, 24, 23, 59, 0));
		let isLeader = false;
		configureCron({ leader: () => isLeader });
		const failoverCalls = [];
		__registerCron('jobs/even-failover', live.cron('0 */2 * * *', 'cron:even-failover', () => { failoverCalls.push(wall); }));
		await stepTo(Date.UTC(2026, 9, 25, 0, 5, 0));
		expect(failoverCalls).toEqual([]);
		isLeader = true;
		await stepTo(Date.UTC(2026, 9, 25, 1, 5, 0));
		expect(failoverCalls).toEqual([]);
	});

	it('deduplicates midnight-crossing (America/Santiago) and 30-minute (Australia/Lord_Howe) DST fall-backs', async () => {
		// America/Santiago falls back on 2026-04-05 00:00 -> 2026-04-04 23:00:
		// 02:30 UTC = 2026-04-04 23:30 CLST (first pass)
		// 03:30 UTC = 2026-04-04 23:30 CLT  (repeated pass)
		installZoneClock('America/Santiago', Date.UTC(2026, 3, 5, 2, 29, 0));
		const santiago = [];
		__registerCron('jobs/santiago', live.cron('30 23 * * *', 'cron:santiago', () => { santiago.push(wall); }));
		await stepTo(Date.UTC(2026, 3, 5, 3, 35, 0));
		expect(santiago).toEqual([Date.UTC(2026, 3, 5, 2, 30, 0)]);

		// Australia/Lord_Howe falls back 30 minutes on 2026-04-05 02:00 -> 01:30:
		// 2026-04-04T14:45 UTC = 2026-04-05 01:45 +11 (first pass)
		// 2026-04-04T15:15 UTC = 2026-04-05 01:45 +10:30 (repeated pass)
		_clearCron();
		installZoneClock('Australia/Lord_Howe', Date.UTC(2026, 3, 4, 14, 44, 0));
		const lordHowe = [];
		__registerCron('jobs/lord-howe', live.cron('45 1 * * *', 'cron:lord-howe', () => { lordHowe.push(wall); }));
		await stepTo(Date.UTC(2026, 3, 4, 15, 20, 0));
		expect(lordHowe).toEqual([Date.UTC(2026, 3, 4, 14, 45, 0)]);
	});

	it('prunes wall-clock dedup state cleanly across HMR rollback, schedule edits, and wall-clock rollback', async () => {
		installZoneClock('America/New_York', Date.UTC(2026, 10, 1, 5, 29, 0));
		const calls = [];
		__registerCron('jobs/edit', live.cron('30 1 * * *', 'cron:edit', () => { calls.push(wall); }));
		await stepTo(Date.UTC(2026, 10, 1, 5, 31, 0));
		expect(calls).toEqual([Date.UTC(2026, 10, 1, 5, 30, 0)]);
		const snapshot = { ...cronRegistry.get('jobs/edit') };
		expect(snapshot.recentWallKeys?.size).toBe(1);

		// HMR schedule edit from fixed-hour to wildcard-hour drops stale recentWallKeys.
		_clearCron({ preserveSlots: true });
		__registerCron('jobs/edit', live.cron('* * * * *', 'cron:edit', () => { calls.push(wall); }));
		expect(cronRegistry.get('jobs/edit')?.recentWallKeys).toBeUndefined();

		// _restoreCronEntry prunes stale keys even when _cronLastSlots has no prior entry.
		_clearCron();
		wall = Date.UTC(2026, 10, 1, 10, 0, 0);
		_restoreCronEntry('jobs/edit', snapshot);
		expect(cronRegistry.get('jobs/edit')?.recentWallKeys).toBeUndefined();

		// Wall-clock rollback before re-registration resets both lastSlot and recentWallKeys.
		_clearCron();
		installZoneClock('America/New_York', Date.UTC(2026, 10, 1, 5, 29, 0));
		const rbCalls = [];
		__registerCron('jobs/rb', live.cron('15,30 1 * * *', 'cron:rb', () => { rbCalls.push(wall); }));
		await stepTo(Date.UTC(2026, 10, 1, 5, 31, 0));
		expect(rbCalls).toEqual([Date.UTC(2026, 10, 1, 5, 30, 0)]);
		wall = Date.UTC(2026, 10, 1, 5, 14, 0);
		__registerCron('jobs/rb', live.cron('15,30 1 * * *', 'cron:rb', () => { rbCalls.push(wall); }));
		expect(cronRegistry.get('jobs/rb')?.recentWallKeys).toBeUndefined();
		const rbTimer = [...timers.values()].sort((a, b) => a.due - b.due)[0];
		rbTimer.due = Date.UTC(2026, 10, 1, 5, 15, 0);
		await stepTo(Date.UTC(2026, 10, 1, 5, 16, 0));
		expect(rbCalls).toEqual([
			Date.UTC(2026, 10, 1, 5, 30, 0),
			Date.UTC(2026, 10, 1, 5, 15, 0)
		]);
	});
});
