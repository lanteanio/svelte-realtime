import { memoryAlarmStore as memStore } from './helpers/alarm-store.js';
// live.alarm: per-room durable alarm primitive. v1 = realtime in-memory scheduler
// + store seam. Tests the alarm mechanism via _bindAlarmCtx (the same binding the
// stream loader-dispatch establishes) + the option validation + the ctx defaults.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { live, configureAlarm, _resetAlarms } from '../src/server.js';
import { _bindAlarmCtx, _pollAlarms } from '../src/server/alarm.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { state, registry } from '../src/server/state.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

describe('live.alarm', () => {
	let platform;
	let savedCron;
	beforeEach(() => {
		savedCron = state.cronPlatform;
		platform = mockPlatform();
		state.cronPlatform = platform;
	});
	afterEach(() => {
		_resetAlarms();
		configureAlarm(null);
		state.cronPlatform = savedCron;
	});

	function alarmCtx(wireTopic, onAlarm) {
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		_bindAlarmCtx(ctx, { wireTopic, onAlarm });
		return ctx;
	}

	it('set / get / delete the room alarm', () => {
		const ctx = alarmCtx('room:1', () => {});
		expect(ctx.getAlarm()).toBeNull();
		const at = Date.now() + 100000;
		ctx.setAlarm(at);
		expect(ctx.getAlarm()).toBe(at);
		ctx.deleteAlarm();
		expect(ctx.getAlarm()).toBeNull();
	});

	it('ctx.setAlarm/deleteAlarm throw outside an alarm-enabled stream; getAlarm returns null', () => {
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		expect(() => ctx.setAlarm(Date.now() + 1000)).toThrow(/alarm/i);
		expect(() => ctx.deleteAlarm()).toThrow(/alarm/i);
		expect(ctx.getAlarm()).toBeNull();
	});

	it('rejects a non-finite at', async () => {
		const ctx = alarmCtx('room:bad', () => {});
		await expect(ctx.setAlarm(NaN)).rejects.toThrow(/finite/);
		await expect(ctx.setAlarm('soon')).rejects.toThrow(/finite/);
		await expect(ctx.setAlarm(Infinity)).rejects.toThrow(/finite/);
	});

	it('fires onAlarm at the scheduled time with no subscribers', async () => {
		let fired = 0;
		const ctx = alarmCtx('room:fire', () => { fired++; });
		ctx.setAlarm(Date.now() + 5);
		await tick(30);
		expect(fired).toBe(1);
	});

	it('is one-shot: after firing the alarm is gone and does not re-fire', async () => {
		let fired = 0;
		const ctx = alarmCtx('room:once', () => { fired++; });
		ctx.setAlarm(Date.now() + 5);
		await tick(30);
		expect(fired).toBe(1);
		expect(ctx.getAlarm()).toBeNull();
		await tick(20);
		expect(fired).toBe(1);
	});

	it('one alarm per room: setAlarm replaces the pending one', async () => {
		let which = 0;
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		_bindAlarmCtx(ctx, { wireTopic: 'room:replace', onAlarm: () => { which = 1; } });
		ctx.setAlarm(Date.now() + 5);
		_bindAlarmCtx(ctx, { wireTopic: 'room:replace', onAlarm: () => { which = 2; } });
		ctx.setAlarm(Date.now() + 5); // replaces - the first timer must be cancelled
		await tick(30);
		expect(which).toBe(2);
	});

	it('deleteAlarm before the fire cancels it', async () => {
		let fired = 0;
		const ctx = alarmCtx('room:cancel', () => { fired++; });
		ctx.setAlarm(Date.now() + 15);
		ctx.deleteAlarm();
		await tick(35);
		expect(fired).toBe(0);
	});

	it('onAlarm receives a fresh ctx that can re-arm (TTL refresh) and publish to its room', async () => {
		// Fake time: two chained 5 ms timers must not depend on how busy the
		// machine is (a 15.6 ms timer tick alone puts the second firing near
		// 31 ms of wall time).
		vi.useFakeTimers();
		try {
			let runs = 0;
			let sawPublish = false;
			const ctx = alarmCtx('room:rearm', (c) => {
				runs++;
				expect(typeof c.publish).toBe('function');
				expect(typeof c.setAlarm).toBe('function');
				c.publish('ping', { runs }); // room-scoped publish, must not throw
				sawPublish = true;
				if (runs === 1) c.setAlarm(Date.now() + 5); // re-arm once
			});
			ctx.setAlarm(Date.now() + 5);
			await vi.advanceTimersByTimeAsync(5);
			expect(runs).toBe(1);
			expect(ctx.getAlarm()).toBe(Date.now() + 5); // re-armed from inside onAlarm
			await vi.advanceTimersByTimeAsync(5);
			expect(runs).toBe(2); // fired, re-armed inside onAlarm, fired again
			expect(sawPublish).toBe(true);
			await vi.advanceTimersByTimeAsync(1000);
			expect(runs).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('a past at fires on the next tick (fire-ASAP, not an error)', async () => {
		let fired = 0;
		const ctx = alarmCtx('room:past', () => { fired++; });
		ctx.setAlarm(Date.now() - 10000);
		await tick(20);
		expect(fired).toBe(1);
	});

	it('a far-future alarm (> the ~24.8-day setTimeout cap) does not fire early and stays pending', async () => {
		// Regression for the setTimeout 32-bit-delay clamp: a delay > 2^31-1 ms is
		// clamped to ~0 and would fire almost immediately. The scheduler must hop
		// toward the real deadline instead.
		let fired = 0;
		const ctx = alarmCtx('room:far', () => { fired++; });
		const at = Date.now() + 40 * 24 * 60 * 60 * 1000; // 40 days
		ctx.setAlarm(at);
		await tick(40);
		expect(fired).toBe(0); // must NOT fire immediately
		expect(ctx.getAlarm()).toBe(at); // still pending toward the real deadline
	});

	describe('cluster leader gate', () => {
		it('a non-leader does not fire', async () => {
			configureAlarm({ leader: () => false });
			let fired = 0;
			const ctx = alarmCtx('room:noleader', () => { fired++; });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(0);
		});

		it('the leader fires', async () => {
			configureAlarm({ leader: () => true });
			let fired = 0;
			const ctx = alarmCtx('room:leader', () => { fired++; });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(1);
		});

		it('a throwing leader fails closed (no fire)', async () => {
			configureAlarm({ leader: () => { throw new Error('boom'); } });
			let fired = 0;
			const ctx = alarmCtx('room:leadererr', () => { fired++; });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(0);
		});
	});

	describe('store seam', () => {
		it('mirrors set/delete to a wired durable store', async () => {
			const ops = [];
			const backing = memStore();
			configureAlarm({ store: {
				...backing,
				set: (t, at, ...rest) => { ops.push(['set', t, at]); return backing.set(t, at, ...rest); },
				delete: (t, ...rest) => { ops.push(['delete', t]); return backing.delete(t, ...rest); }
			} });
			const ctx = alarmCtx('room:store', () => {});
			const at = Date.now() + 100000;
			await ctx.setAlarm(at);
			await ctx.deleteAlarm();
			expect(ops).toEqual([['set', 'room:store', at], ['delete', 'room:store']]);
			expect(backing.get('room:store')).toBeNull();
		});

		it('passes stable id, legacy path, and tenant metadata to store.set', async () => {
			let captured;
			configureAlarm({ store: { ...memStore(), set: (t, at, meta) => { captured = meta; return true; } } });
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: '@t/acme/room:7', onAlarm: () => {}, alarmId: 'room-message-expiry', path: 'rooms/messages', tenantId: 'acme' });
			await ctx.setAlarm(Date.now() + 1000);
			expect(captured).toEqual({ alarmId: 'room-message-expiry', path: 'rooms/messages', tenantId: 'acme' });
		});
	});

	describe('durable recovery poll', () => {
		// A minimal in-memory durable store: topic -> { at, meta }. delete() returns
		// the atomic-claim boolean; due() returns rows with at <= now.


		const registered = [];
		function registerAlarmStream(path, onAlarm, id) {
			const fn = live.stream('topic:' + path, () => ({}), { alarm: { onAlarm, ...(id ? { id } : {}) } });
			registry.set(path, fn);
			registered.push(path);
			return fn;
		}
		afterEach(() => { for (const p of registered) registry.delete(p); registered.length = 0; });

		it('leaves a recovered row pending if the clock moves back before its claim', async () => {
			const store = memStore();
			let now = 100;
			const due = store.due.bind(store);
			const claimRow = store.claim.bind(store);
			const fire = vi.fn();
			registerAlarmStream('rooms/clock', fire);
			store.seed('room:clock', 100, { path: 'rooms/clock', tenantId: null });
			const claim = vi.spyOn(store, 'claim');
			vi.spyOn(store, 'due').mockImplementationOnce(cutoff => {
				const rows = due(cutoff);
				now = 99;
				return rows;
			});
			configureAlarm({ store });
			setRuntimeEnv({ clock: { wallEpoch: () => now } });
			try {
				await _pollAlarms();
				expect(claim).not.toHaveBeenCalled();
				expect(fire).not.toHaveBeenCalled();
				expect(store.rows.has('room:clock')).toBe(true);
				now = 103;
				// The row is due when claimed. A later clock step cannot undo that claim.
				claim.mockImplementationOnce((...args) => {
					now = 99;
					return claimRow(...args);
				});
				await _pollAlarms();
				expect(fire).toHaveBeenCalledTimes(1);
				expect(fire.mock.calls[0][0].alarm).toMatchObject({ at: 100, firedAt: 103, lateMs: 3, recovered: true });
			} finally {
				resetRuntimeEnv();
			}
		});

		it('fires an orphaned due alarm by re-resolving onAlarm from the persisted path', async () => {
			let fired = null;
			registerAlarmStream('rooms/orphan', (c) => { fired = c; });
			const store = memStore();
			configureAlarm({ store });
			// Simulate an alarm armed before a restart: only the durable row exists
			// (no in-memory _pending entry anywhere), already overdue.
			store.seed('room:orphan', Date.now() - 1000, { path: 'rooms/orphan', tenantId: null });
			await _pollAlarms();
			expect(fired).not.toBeNull();
			expect(typeof fired.publish).toBe('function');
			expect(store.rows.has('room:orphan')).toBe(false); // claimed (single-fire)
		});

		it('skips a topic still live in _pending (the owner timer fires it)', async () => {
			let pollFired = 0;
			registerAlarmStream('rooms/live', () => { pollFired++; });
			const store = memStore();
			configureAlarm({ store });
			// Arm a live future in-memory alarm (stays in _pending)...
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:live', onAlarm: () => {}, path: 'rooms/live', tenantId: null });
			await ctx.setAlarm(Date.now() + 100000);
			// ...but desync the durable row to overdue so due() returns it.
			store.rows.get('room:live').at = Date.now() - 1000;
			await _pollAlarms();
			expect(pollFired).toBe(0); // poll deferred to the live timer
			expect(store.rows.has('room:live')).toBe(true); // not claimed by the poll
		});

		it('does not fire when the claim is lost (delete returns false)', async () => {
			let fired = 0;
			registerAlarmStream('rooms/claimed', () => { fired++; });
			const store = {
				...memStore(), due: () => [{ topic: 'room:claimed', generation: '1', at: Date.now() - 1, meta: { path: 'rooms/claimed' } }],
				claim: () => null // another instance already claimed it
			};
			configureAlarm({ store });
			await _pollAlarms();
			expect(fired).toBe(0);
		});

		it('retains an unresolved row for a compatible worker or rollback', async () => {
			const store = memStore();
			configureAlarm({ store });
			store.seed('room:gone', Date.now() - 1000, { path: 'rooms/does-not-exist' });
			await _pollAlarms();
			expect(store.rows.has('room:gone')).toBe(true);
		});

		it('recovers an in-flight alarm by stable id after its RPC path is renamed', async () => {
			let fired = 0;
			registerAlarmStream('rooms/new-name', () => { fired++; }, 'room-expiry');
			const store = memStore();
			configureAlarm({ store });
			store.seed('room:renamed', Date.now() - 1000, {
				alarmId: 'room-expiry',
				path: 'rooms/old-name',
				tenantId: null
			});
			await _pollAlarms();
			expect(fired).toBe(1);
			expect(store.rows.has('room:renamed')).toBe(false);
		});

		it('does not fall back to a reused path when the persisted stable id is missing', async () => {
			let wrongHandlerFired = 0;
			registerAlarmStream('rooms/reused-path', () => { wrongHandlerFired++; }, 'different-alarm');
			const store = memStore();
			configureAlarm({ store });
			store.seed('room:missing-id', Date.now() - 1000, {
				alarmId: 'retired-alarm',
				path: 'rooms/reused-path',
				tenantId: null
			});
			await _pollAlarms();
			expect(wrongHandlerFired).toBe(0);
			expect(store.rows.has('room:missing-id')).toBe(true);
		});

		it('fails closed and retains the row when a stable alarm id is duplicated', async () => {
			let fired = 0;
			registerAlarmStream('rooms/duplicate-a', () => { fired++; }, 'duplicate-alarm');
			registerAlarmStream('rooms/duplicate-b', () => { fired++; }, 'duplicate-alarm');
			const store = memStore();
			configureAlarm({ store });
			store.seed('room:duplicate', Date.now() - 1000, {
				alarmId: 'duplicate-alarm',
				path: 'rooms/gone',
				tenantId: null
			});
			await _pollAlarms();
			expect(fired).toBe(0);
			expect(store.rows.has('room:duplicate')).toBe(true);
		});

		it('the recovery poll is leader-gated', async () => {
			let fired = 0;
			registerAlarmStream('rooms/gated', () => { fired++; });
			const store = memStore();
			store.seed('room:gated', Date.now() - 1000, { path: 'rooms/gated' });

			configureAlarm({ store, leader: () => false });
			await _pollAlarms();
			expect(fired).toBe(0); // non-leader does not sweep
			expect(store.rows.has('room:gated')).toBe(true);

			configureAlarm({ store, leader: () => true });
			await _pollAlarms();
			expect(fired).toBe(1); // leader recovers it
			expect(store.rows.has('room:gated')).toBe(false);
		});

		it('a store without due() runs no poll and does not throw', async () => {
			let fired = 0;
			registerAlarmStream('rooms/nodue', () => { fired++; });
			const store = memStore();
			delete store.due;
			configureAlarm({ store });
			await _pollAlarms(); // guarded: no due -> no-op
			expect(fired).toBe(0);
		});

		it('a store-backed alarm armed on a NON-leader still fires PRECISELY via its own timer', async () => {
			// With a store, the atomic delete-claim - not the leader gate - arbitrates
			// single-fire, so the arming instance (a non-leader, the common case since
			// clients are load-balanced) must fire on time rather than wait for the
			// leader's up-to-pollMs-late recovery sweep.
			let fired = 0;
			const store = memStore();
			configureAlarm({ store, leader: () => false });
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:nonleader-precise', onAlarm: () => { fired++; }, path: 'rooms/x', tenantId: null });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(1);                                        // fired precisely, not dropped/late
			expect(store.rows.has('room:nonleader-precise')).toBe(false); // its own claim consumed the row
		});

		it('a store-backed non-leader alarm with misfireMs < pollMs is NOT silently dropped', async () => {
			// Pre-fix, a non-leader precise fire returned at the leader gate, leaving
			// only the recovery sweep - which drops any alarm later than misfireMs. A
			// healthy cluster thus silently dropped the majority of misfire-guarded
			// alarms. The precise fire is on time, so misfireMs never trips.
			let fired = 0;
			const store = memStore();
			configureAlarm({ store, leader: () => false });
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:nonleader-mf', onAlarm: () => { fired++; }, misfireMs: 100 });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(1);
		});

		it('the store claim single-fires: after a non-leader fires precisely, the leader recovery poll does not re-fire', async () => {
			let fired = 0;
			const store = memStore();
			configureAlarm({ store, leader: () => false });
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:sf', onAlarm: () => { fired++; }, path: 'rooms/sf', tenantId: null });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(1);
			// The leader's recovery poll now runs; the row was already claimed/deleted.
			configureAlarm({ store, leader: () => true });
			await _pollAlarms();
			expect(fired).toBe(1); // no double-fire - the atomic delete-claim arbitrated
		});

		it('WITHOUT a store, the leader gate still applies to the precise timer (leader-only firing preserved)', async () => {
			// The discouraged leader-without-store config keeps today's behavior: the
			// in-memory timer is the sole arbiter, so only the leader fires.
			let fired = 0;
			configureAlarm({ leader: () => false });
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:nostore-nonleader', onAlarm: () => { fired++; } });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(0);
		});
	});

	describe('fire-time visibility (ctx.alarm) + misfire policy', () => {


		it.each(['memory', 'durable'])('waits for the wall deadline before a %s timer can fire', async (mode) => {
			const store = memStore();
			const claim = vi.spyOn(store, 'claim');
			if (mode === 'durable') configureAlarm({ store });
			let now = 100;
			const timers = [];
			setRuntimeEnv({
				clock: { wallEpoch: () => now },
				timers: {
					set(callback, delay) {
						const timer = { callback, delay };
						timers.push(timer);
						return timer;
					},
					clear() {}
				}
			});
			try {
				const fire = vi.fn();
				const ctx = alarmCtx('room:clock', fire);
				await ctx.setAlarm(110);
				expect(timers[0].delay).toBe(10);
				now = 109;
				await timers.shift().callback();
				expect(fire).not.toHaveBeenCalled();
				expect(claim).not.toHaveBeenCalled();
				expect(ctx.getAlarm()).toBe(110);
				expect(timers[0].delay).toBe(1);
				now = 110;
				await timers.shift().callback();
				expect(fire).toHaveBeenCalledTimes(1);
				expect(fire.mock.calls[0][0].alarm).toMatchObject({ at: 110, firedAt: 110, lateMs: 0, recovered: false });
				expect(timers).toHaveLength(0);
			} finally {
				resetRuntimeEnv();
			}
		});

		it('exposes ctx.alarm = { at, firedAt, lateMs, recovered:false } on a timer fire', async () => {
			let seen = null;
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:vis', onAlarm: (c) => { seen = c.alarm; } });
			const at = Date.now() + 5;
			ctx.setAlarm(at);
			await tick(30);
			expect(seen).not.toBeNull();
			expect(seen.at).toBe(at);
			expect(seen.firedAt).toBeGreaterThanOrEqual(at);
			expect(seen.lateMs).toBe(seen.firedAt - at);
			expect(seen.recovered).toBe(false);
			expect(Object.isFrozen(seen)).toBe(true);
		});

		it('a past-deadline fire reports positive lateMs', async () => {
			let seen = null;
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:late', onAlarm: (c) => { seen = c.alarm; } });
			ctx.setAlarm(Date.now() - 500); // "fire ASAP" intent
			await tick(30);
			expect(seen).not.toBeNull();
			expect(seen.lateMs).toBeGreaterThanOrEqual(500 - 5);
		});

		it('misfireMs skips a fire past the threshold (entry consumed, not retried)', async () => {
			let fired = 0;
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:mf-skip', onAlarm: () => { fired++; }, misfireMs: 100 });
			ctx.setAlarm(Date.now() - 1000); // already 1000ms past the window
			await tick(30);
			expect(fired).toBe(0);
			expect(ctx.getAlarm()).toBeNull(); // spent, not pending
		});

		it('misfireMs within the threshold still fires', async () => {
			let fired = 0;
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:mf-ok', onAlarm: () => { fired++; }, misfireMs: 60000 });
			ctx.setAlarm(Date.now() + 5);
			await tick(30);
			expect(fired).toBe(1);
		});

		it('misfireMs consumes the durable row on skip (claimed, no re-fire)', async () => {
			let fired = 0;
			const store = memStore();
			configureAlarm({ store });
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, { wireTopic: 'room:mf-durable', onAlarm: () => { fired++; }, misfireMs: 100 });
			ctx.setAlarm(Date.now() - 1000);
			await tick(30);
			expect(fired).toBe(0);
			expect(store.rows.has('room:mf-durable')).toBe(false); // claimed before the skip
		});

		it('a recovered alarm exposes recovered:true + lateMs from the persisted at', async () => {
			let seen = null;
			const fn = live.stream('topic:rooms/rec-vis', () => ({}), { alarm: { onAlarm: (c) => { seen = c.alarm; } } });
			registry.set('rooms/rec-vis', fn);
			try {
				const store = memStore();
				configureAlarm({ store });
				const at = Date.now() - 2000;
				store.seed('room:rec-vis', at, { path: 'rooms/rec-vis', tenantId: null });
				await _pollAlarms();
				expect(seen).not.toBeNull();
				expect(seen.at).toBe(at);
				expect(seen.recovered).toBe(true);
				expect(seen.lateMs).toBeGreaterThanOrEqual(2000 - 5);
			} finally {
				registry.delete('rooms/rec-vis');
			}
		});

		it('the recovery poll honors the stream-declared misfireMs (skip claims + GCs the row)', async () => {
			let fired = 0;
			const fn = live.stream('topic:rooms/rec-mf', () => ({}), { alarm: { onAlarm: () => { fired++; }, misfireMs: 100 } });
			registry.set('rooms/rec-mf', fn);
			try {
				const store = memStore();
				configureAlarm({ store });
				store.seed('room:rec-mf', Date.now() - 5000, { path: 'rooms/rec-mf', tenantId: null });
				await _pollAlarms();
				expect(fired).toBe(0);
				expect(store.rows.has('room:rec-mf')).toBe(false); // claimed + dropped
			} finally {
				registry.delete('rooms/rec-mf');
			}
		});

		it('a re-armed alarm keeps the misfire policy', async () => {
			let fired = 0;
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(ctx, {
				wireTopic: 'room:mf-rearm',
				onAlarm: (c) => {
					fired++;
					if (fired === 1) c.setAlarm(Date.now() - 1000); // re-arm already past the window
				},
				misfireMs: 100
			});
			ctx.setAlarm(Date.now() + 5); // first fire is on time
			await tick(40);
			expect(fired).toBe(1); // the stale re-arm was skipped by the inherited policy
		});
	});

	describe('live.stream alarm option', () => {
	it('accepts a valid alarm config and marks __streamOptions.alarm', () => {
			const onAlarm = () => {};
			const s = live.stream('room:opt', () => ({}), { alarm: { id: 'room-expiry.v1', onAlarm } });
			expect(s.__streamOptions.alarm.onAlarm).toBe(onAlarm);
			expect(s.__streamOptions.alarm.id).toBe('room-expiry.v1');
		});

		it('validates the stable alarm id at declaration time', () => {
			const onAlarm = () => {};
			expect(() => live.stream('room:id1', () => ({}), { alarm: { id: '', onAlarm } })).toThrow(/alarm\.id/);
			expect(() => live.stream('room:id2', () => ({}), { alarm: { id: 'bad id', onAlarm } })).toThrow(/alarm\.id/);
			expect(() => live.stream('room:id3', () => ({}), { alarm: { id: 'room-expiry:v2', onAlarm } })).not.toThrow();
		});

		it('rejects a malformed alarm config at declaration time', () => {
			expect(() => live.stream('room:bad1', () => ({}), { alarm: {} })).toThrow(/onAlarm/);
			expect(() => live.stream('room:bad2', () => ({}), { alarm: { onAlarm: 'nope' } })).toThrow(/onAlarm/);
			expect(() => live.stream('room:bad3', () => ({}), { alarm: 42 })).toThrow(/alarm/);
		});

		it('validates misfireMs at declaration time', () => {
			const onAlarm = () => {};
			expect(() => live.stream('room:mf1', () => ({}), { alarm: { onAlarm, misfireMs: -1 } })).toThrow(/misfireMs/);
			expect(() => live.stream('room:mf2', () => ({}), { alarm: { onAlarm, misfireMs: NaN } })).toThrow(/misfireMs/);
			expect(() => live.stream('room:mf3', () => ({}), { alarm: { onAlarm, misfireMs: '5s' } })).toThrow(/misfireMs/);
			expect(() => live.stream('room:mf4', () => ({}), { alarm: { onAlarm, misfireMs: 60000 } })).not.toThrow();
		});
	});

	describe('configureAlarm validation', () => {
		it('rejects a bad store / leader and requires at least one field', () => {
			expect(() => configureAlarm({})).toThrow(/at least one/);
			expect(() => configureAlarm({ store: {} })).toThrow(expect.objectContaining({
				constructor: Error,
				message: expect.stringMatching(/svelte-adapter-uws-extensions 0\.6\.0-next\.65.*store must implement nextGeneration.*\[REALTIME-ERR-ALARM-STORE-CONTRACT\]/)
			}));
			expect(() => configureAlarm({ leader: 'x' })).toThrow(/leader must be a function/);
			expect(() => configureAlarm(42)).toThrow(/object or null/);
			expect(() => configureAlarm(null)).not.toThrow();
		});
	});
});
