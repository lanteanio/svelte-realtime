import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { live, __registerCron, setCronPlatform, configureCron, _clearCron, _tickCron } from '../src/server.js';
import { _stopCronScheduler, _cronIntrospect } from '../src/server/cron-engine.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { _resetLazy } from '../src/server/lazy.js';
import { _lazyQueue } from '../src/server/state.js';

const origin = Date.UTC(2026, 0, 1);
let wall, lag, timers;
function installClock() {
	wall = origin + 123; lag = 900; timers = new Map();
	const arm = (callback, delay, interval = false) => {
		const handle = { callback, due: wall + delay, delay, interval, unref() {} };
		timers.set(handle, handle); return handle;
	};
	setRuntimeEnv({ tz: 'UTC', clock: {
		wallEpoch: () => wall, now: () => Math.floor((wall - lag) / 1000) * 1000, monotonic: () => wall
	}, timers: {
		set: (fn, ms) => arm(fn, ms), clear: h => timers.delete(h),
		setInterval: (fn, ms) => arm(fn, ms, true), clearInterval: h => timers.delete(h)
	} });
}
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
async function wake(lateness = 0) {
	const next = [...timers.values()].sort((a, b) => a.due - b.due)[0];
	expect(next, 'scheduler must remain armed').toBeDefined();
	wall = Math.max(wall, next.due) + lateness;
	if (next.interval) next.due = wall + next.delay;
	else timers.delete(next);
	await next.callback(); await flush(); return next;
}
function register(path, schedule, calls) {
	__registerCron(path, live.cron(schedule, path, () => { calls.push(wall - origin); }));
}

beforeEach(() => {
	_clearCron(); configureCron({ leader: null }); _resetLazy(); _lazyQueue.length = 0;
	installClock(); setCronPlatform({ publish() {} });
});
afterEach(() => { configureCron({ leader: null }); _clearCron(); _lazyQueue.length = 0; _resetLazy(); resetRuntimeEnv(); });

describe('cron wall-clock boundaries', () => {
	it.each(['follower', 'error'])('does not replay a minute observed before gaining leadership from %s', async (mode) => {
		let leader = false;
		configureCron({ leader: () => {
			if (!leader && mode === 'error') throw new Error('Lease unavailable');
			return leader;
		} });
		const minutes = [], seconds = [];
		register('minutes', '* * * * *', minutes);
		register('seconds', '* * * * * *', seconds);
		await wake();
		wall = origin + 15000;
		leader = true;
		await wake();
		expect(minutes).toEqual([]);
		expect(seconds).toEqual([15000]);
		wall = origin + 60000;
		await wake();
		expect(minutes).toEqual([60000]);
	});

	it('evaluates each matching minute once despite repeated timer drift and cached-clock lag', async () => {
		const calls = []; register('minutes', '* * * * *', calls);
		for (let i = 0; i < 122; i++) { lag = i % 2 ? 900 : 100; await wake(500); }
		expect(calls.map(at => Math.floor(at / 60000))).toEqual(Array.from({ length: 122 }, (_, i) => i));
	});

	it('evaluates a five-field job once when startup and the second timer share a minute boundary', async () => {
		wall = origin + 59000;
		const minutes = [], seconds = [];
		register('seconds', '* * * * * *', seconds);
		register('minutes', '* * * * *', minutes);
		const overlapping = [...timers.values()];
		expect(overlapping).toHaveLength(2);
		expect(overlapping.map(timer => timer.due)).toEqual([origin + 60000, origin + 60000]);
		for (const timer of overlapping) {
			timers.delete(timer);
			wall = timer.due;
			await timer.callback();
			await flush();
		}
		expect(minutes).toEqual([60000]);
		expect(seconds).toEqual([60000]);
	});

	it('evaluates each second once when startup overlaps an aligned wakeup', async () => {
		const calls = []; register('seconds', '* * * * * *', calls);
		for (let i = 0; i < 82; i++) await wake(400);
		expect(calls.map(at => Math.floor(at / 1000))).toEqual(Array.from({ length: 81 }, (_, i) => i + 1));
	});

	it('coalesces a long pause independently for minute and second schedules', async () => {
		const minutes = [], seconds = [];
		register('minutes', '* * * * *', minutes); register('seconds', '* * * * * *', seconds);
		await wake(); wall = origin + 122500; await wake();
		expect(minutes.map(at => Math.floor(at / 60000))).toEqual([0, 2]);
		expect(seconds.map(at => Math.floor(at / 1000))).toEqual([1, 122]);
		await wake();
		expect(minutes).toHaveLength(2); expect(seconds.at(-1)).toBe(123000);
	});

	it('ignores an already delivered callback without firing or adding another timer', async () => {
		const calls = []; register('minutes', '* * * * *', calls);
		const callback = (await wake()).callback;
		const armed = [...timers.keys()]; await callback(); await flush();
		expect(calls).toHaveLength(1); expect([...timers.keys()]).toEqual(armed);
	});

	it('does not repeat evaluated minutes or seconds after wall-clock rollback', async () => {
		const minutes = [], seconds = [];
		register('minutes', '* * * * *', minutes); register('seconds', '* * * * * *', seconds);
		wall = origin + 122000; await wake();
		const callback = [...timers.values()].sort((a, b) => a.due - b.due)[0];
		timers.delete(callback); wall = origin + 61000; await callback.callback(); await flush();
		expect(minutes.map(at => Math.floor(at / 60000))).toEqual([2]);
		expect(seconds.map(at => Math.floor(at / 1000))).toEqual([122]);
		wall = origin + 180000; await wake();
		expect(minutes.map(at => Math.floor(at / 60000))).toEqual([2, 3]);
		expect(seconds.map(at => Math.floor(at / 1000))).toEqual([122, 180]);
	});

	it('upgrades minute scheduling without repeating its evaluated slot or honoring canceled callbacks', async () => {
		const minutes = [], seconds = []; register('minutes', '* * * * *', minutes);
		await wake(); const stale = [...timers.values()][0];
		register('seconds', '* * * * * *', seconds);
		await stale.callback(); await flush();
		expect(timers.size).toBe(1); expect(_cronIntrospect().secondResolution).toBe(true);
		await wake(); expect(minutes).toHaveLength(1); expect(seconds).toHaveLength(1);
	});

	it('stops queued callbacks without rearming and resets slot ownership for a fresh registration', async () => {
		const first = []; register('minutes', '* * * * *', first);
		const stale = [...timers.values()]; _stopCronScheduler();
		for (const timer of stale) await timer.callback();
		expect(timers.size).toBe(0); expect(first).toEqual([]);
		expect(_cronIntrospect().schedulerActive).toBe(false);
		_clearCron(); const fresh = []; register('minutes', '* * * * *', fresh);
		await wake(); expect(fresh).toHaveLength(1);
	});

	it.each([[false, false], [false, true], [true, false], [true, true]])('rechecks lazy startup ownership with stopped=%s and seconds=%s', async (stopped, seconds) => {
		let resolve; const calls = [];
		const loader = () => new Promise(r => { resolve = r; }); loader.__lazy = true;
		__registerCron('lazy', loader);
		const startup = [...timers.values()].sort((a, b) => a.due - b.due)[0];
		timers.delete(startup); wall = startup.due;
		const pending = startup.callback(); await flush();
		wall = origin + 122500;
		if (stopped) _stopCronScheduler();
		resolve(live.cron(seconds ? '* * * * * *' : '* * * * *', 'lazy', () => { calls.push(wall - origin); }));
		await pending; await flush();
		expect(calls).toEqual(stopped ? [] : [122500]);
		if (stopped) expect(timers.size).toBe(0);
	});

	it('keeps explicit manual ticks forceable within one minute', async () => {
		const calls = []; register('minutes', '* * * * *', calls);
		await _tickCron(); await flush(); await _tickCron(); await flush();
		expect(calls).toHaveLength(2);
	});

	describe('with a leader that notes what it started', () => {
		// The part of the extensions' leader that a server shares through Redis.
		let started, handedOver, claims;
		beforeEach(() => { started = new Map(); handedOver = true; claims = []; });
		function server(leads, schedule = '* * * * *') {
			_clearCron();
			const calls = [], slots = {
				onLead: null,
				async claim(path, at, late) {
					claims.push([path, at - origin, late]);
					if ((late && !handedOver) || started.get(path) >= at) return false;
					started.set(path, at);
					return true;
				}
			};
			const self = { calls, slots, leads };
			const leader = () => self.leads;
			leader[Symbol.for('svelte-realtime.cron-slots.v1')] = slots;
			configureCron({ leader });
			register('mail', schedule, calls);
			return self;
		}
		async function lead(self) { self.leads = true; self.slots.onLead(); await flush(); }

		it.each(['lost', 'replaced', 'stopped'])('drops a pending job when the leader is %s', async how => {
			const old = server(true);
			let release;
			old.slots.claim = () => new Promise(resolve => { release = resolve; });
			await wake();
			if (how === 'lost') old.leads = false;
			else if (how === 'replaced') configureCron({ leader: () => true });
			else _stopCronScheduler();
			release(true);
			await flush();
			expect(old.calls).toEqual([]);
		});

		it('does not repeat a job on a server that starts in the minute the old one ran it', async () => {
			const old = server(true);
			await wake();
			expect(old.calls).toHaveLength(1);
			const next = server(true);
			await wake();
			expect(next.calls).toEqual([]);
			await wake();
			expect(next.calls).toEqual([60_000]);
		});

		it('runs a job that nobody started on a server that starts within the minute', async () => {
			wall = origin + 30_000;
			const next = server(true);
			await wake();
			expect(next.calls).toEqual([31_000]);
			expect(claims).toEqual([['mail', 0, false]]);
		});

		it('makes up for the minute that began without a leader, once and only within it', async () => {
			const next = server(false);
			await wake();
			expect(next.calls).toEqual([]);
			wall = origin + 4000;
			await lead(next); await lead(next);
			expect(next.calls).toEqual([4000]);
			expect(claims).toEqual([['mail', 0, true]]);
			next.leads = false;
			await wake();
			wall = origin + 120_001;
			await lead(next);
			expect(next.calls).toEqual([4000]);
		});

		it('leaves a missed minute out when the old leader ran it or may have', async () => {
			started.set('mail', origin);
			const next = server(false);
			await wake();
			await lead(next);
			started.clear(); handedOver = false; next.leads = false;
			await wake();
			await lead(next);
			expect(claims.map(([, at, late]) => [at, late])).toEqual([[0, true], [60_000, true]]);
			expect(next.calls).toEqual([]);
		});

		it('claims a job with seconds by its second and never makes up for one', async () => {
			const next = server(false, '*/2 * * * * *');
			await wake(); await wake(); await wake();
			expect(wall).toBe(origin + 2000);
			await lead(next);
			expect(claims).toEqual([]);
			await wake(); await wake();
			expect(claims).toEqual([['mail', 4000, false]]);
			expect(next.calls).toEqual([4000]);
		});

		it('asks for nothing when no job is due, after a stop or for a leader that was replaced', async () => {
			const old = server(true, '30 5 * * *');
			await wake(); await wake(); await lead(old);
			const replaced = old.slots;
			const next = server(false);
			expect(replaced.onLead).toBeNull();
			await wake();
			_stopCronScheduler();
			await lead(next);
			expect(claims).toEqual([]);
			expect(next.calls).toEqual([]);
		});
	});
});
