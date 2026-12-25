import { memoryAlarmStore as memStore } from './helpers/alarm-store.js';
// live.alarm: per-room durable alarm primitive. v1 = realtime in-memory scheduler
// + store seam. Tests the alarm mechanism via _bindAlarmCtx (the same binding the
// stream loader-dispatch establishes) + the option validation + the ctx defaults.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { live, configureAlarm, _resetAlarms } from '../src/server.js';
import { _bindAlarmCtx, _pollAlarms, _resumeAlarms, _stopAlarmPoll } from '../src/server/alarm.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { state, registry } from '../src/server/state.js';
import { ALARM_STORE_MIN_EXTENSIONS_VERSION } from '../src/error-registry.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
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

		it.each([
			['a throwing leader', () => { throw new Error('boom'); }],
			['a leader that returns a promise', () => Promise.resolve(true)],
			['a leader whose lookup rejects', () => Promise.reject(new Error('boom'))]
		])('%s fails closed (no fire)', async (_, leader) => {
			configureAlarm({ leader });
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

		describe('bounded recovery sweeps', () => {
			const meta = { path: 'rooms/expiry', alarmId: 'expiry' };
			let now, store, fire, restoreSink;

			function pagedStore() {
				const store = memStore();
				const due = store.due;
				store.due = vi.fn((cutoff, { after } = {}) => due(cutoff)
					.filter(row => !after || row.at > after.fireAt || (row.at === after.fireAt && row.topic > after.topic))
					.sort((a, b) => a.at - b.at || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0))
					.slice(0, 2));
				return store;
			}

			beforeEach(() => {
				now = 100;
				setRuntimeEnv({ clock: { wallEpoch: () => now } });
				restoreSink = setOperationalEventSink(() => {});
				fire = vi.fn();
				registerAlarmStream(meta.path, fire, meta.alarmId);
				store = pagedStore();
				for (let i = 0; i < 101; i++) {
					store.seed('old:' + String(i).padStart(3, '0'), 10, { ...meta, alarmId: 'unavailable' });
				}
				configureAlarm({ store });
			});
			afterEach(() => { restoreSink(); resetRuntimeEnv(); });

			it('continues past 50 pages at one deadline, reads on to newly due alarms and returns to the head', async () => {
				store.seed('@t/acme/room', 11, { ...meta, tenantId: 'beta' });
				store.seed('@s/room', 11, { ...meta, tenantId: 'acme' });
				store.seed('tail', 12, meta);
				const claim = vi.spyOn(store, 'claim');
				await _pollAlarms();
				expect(store.due).toHaveBeenCalledTimes(50);
				expect(claim).not.toHaveBeenCalled();

				store.seed('head', 9, meta);
				store.seed('later', ++now, meta);
				await _pollAlarms();
				expect(store.due.mock.calls[50]).toEqual([100, { after: { fireAt: 10, topic: 'old:099' } }]);
				expect(claim.mock.calls).toEqual([['tail', '1'], ['later', '1']]);
				expect(fire).toHaveBeenCalledTimes(2);
				expect(fire.mock.calls[0][0].alarm).toMatchObject({ at: 12, recovered: true });

				store.due.mockClear();
				await _pollAlarms();
				expect(store.due.mock.calls[0]).toEqual([101]);
				expect(claim.mock.calls).toEqual([['tail', '1'], ['later', '1'], ['head', '1']]);
				expect(fire).toHaveBeenCalledTimes(3);
				expect(store.rows.size).toBe(103);
			});

			it('returns to the head when newly due rows fill the rest of a resumed poll', async () => {
				await _pollAlarms();
				now++;
				store.seed('head', 9, meta);
				for (let i = 0; i < 101; i++) {
					store.seed('new:' + String(i).padStart(3, '0'), now, { ...meta, alarmId: 'unavailable' });
				}
				await _pollAlarms();
				expect(store.due).toHaveBeenCalledTimes(100);
				expect(fire).not.toHaveBeenCalled();
				await _pollAlarms();
				expect(store.due.mock.calls[100]).toEqual([101]);
				expect(fire).toHaveBeenCalledOnce();
			});

			it.each(['store replacement', 'leader replacement', 'leadership loss', 'leader error', 'HMR'])(
				'starts at the head after %s', async change => {
					const leader = vi.fn(() => true);
					configureAlarm({ leader });
					await _pollAlarms();
					expect(store.due).toHaveBeenCalledTimes(50);
					if (change === 'store replacement') {
						store = pagedStore();
						configureAlarm({ store });
					} else if (change === 'leader replacement') {
						configureAlarm({ leader: () => true });
					} else if (change === 'HMR') {
						_resetAlarms();
						_resumeAlarms();
					} else {
						if (change === 'leader error') leader.mockImplementationOnce(() => { throw new Error('unavailable'); });
						else leader.mockReturnValueOnce(false);
						await _pollAlarms();
						expect(store.due).toHaveBeenCalledTimes(50);
					}
					store.seed('head', 1, meta);
					store.due.mockClear();
					await _pollAlarms();
					expect(store.due.mock.calls[0]).toEqual([100]);
					expect(fire).toHaveBeenCalledTimes(1);
				}
			);

			it('keeps its place when the store and leader are configured again unchanged', async () => {
				const leader = () => true;
				configureAlarm({ leader });
				store.seed('tail', 12, meta);
				await _pollAlarms();
				configureAlarm({ pollMs: 60000 });
				configureAlarm({ store, leader });
				await _pollAlarms();
				expect(store.due.mock.calls[50]).toEqual([100, { after: { fireAt: 10, topic: 'old:099' } }]);
				expect(fire).toHaveBeenCalledOnce();
			});

			it('stops reading pages once an overlapping poll has moved on', async () => {
				const paused = Promise.withResolvers();
				const resume = Promise.withResolvers();
				const due = store.due.getMockImplementation();
				store.due.mockImplementationOnce(async (...args) => {
					paused.resolve();
					await resume.promise;
					return due(...args);
				});
				const first = _pollAlarms();
				await paused.promise;
				await _pollAlarms();
				expect(store.due).toHaveBeenCalledTimes(51);
				resume.resolve();
				await first;
				expect(store.due).toHaveBeenCalledTimes(51);
			});

			it('returns to the head if the stored cursor fails', async () => {
				await _pollAlarms();
				store.seed('head', 1, meta);
				store.due.mockRejectedValueOnce(new Error('cursor unavailable'));
				await _pollAlarms();
				await _pollAlarms();
				expect(fire).toHaveBeenCalledOnce();
			});

			it('drains a store without cursors past a retained row and stops when a page repeats', async () => {
				store = memStore();
				const due = store.due;
				store.due = vi.fn(cutoff => due(cutoff).sort((a, b) => a.at - b.at).slice(0, 2));
				store.seed('retained', 10, { ...meta, alarmId: 'unavailable' });
				for (let i = 0; i < 60; i++) store.seed('due:' + i, 11, meta);
				configureAlarm({ store });
				await _pollAlarms();
				expect(store.due).toHaveBeenCalledTimes(50);
				expect(fire).toHaveBeenCalledTimes(50);
				await _pollAlarms();
				expect(store.due.mock.calls[50]).toEqual([100]);
				expect(store.due).toHaveBeenCalledTimes(61);
				expect(fire).toHaveBeenCalledTimes(60);
				expect([...store.rows.keys()]).toEqual(['retained']);
			});

			it('checks a replacement leader before requesting another page', async () => {
				const replacement = vi.fn(() => false);
				configureAlarm({ leader: () => true });
				fire.mockImplementationOnce(() => configureAlarm({ leader: replacement }));
				store.seed('head', 1, { alarmId: 'unavailable' });
				store.seed('replace', 2, meta);
				store.seed('next', 3, meta);
				await _pollAlarms();
				expect(replacement).toHaveBeenCalledOnce();
				expect(store.due).toHaveBeenCalledOnce();
				expect(fire).toHaveBeenCalledOnce();
				expect(store.get('next')).not.toBeNull();
			});

			it.each(['leader replaced', 'leadership lost', 'leader error', 'disabled'])(
				'stops before the next claim on a fetched page when %s', async change => {
					let active = true;
					configureAlarm({ leader: () => {
						if (!active && change === 'leader error') throw new Error('unavailable');
						return active;
					} });
					store.seed('first', 1, meta);
					store.seed('second', 2, meta);
					fire.mockImplementationOnce(() => {
						if (change === 'disabled') configureAlarm(null);
						else if (change === 'leader replaced') configureAlarm({ leader: () => false });
						else active = false;
					});
					await _pollAlarms();
					expect(fire).toHaveBeenCalledOnce();
					expect(store.get('first')).toBeNull();
					expect(store.get('second')).not.toBeNull();
				}
			);

			it('checks leadership again after reading a page', async () => {
				store.seed('head', 1, meta);
				const due = store.due.getMockImplementation();
				store.due.mockImplementationOnce(cutoff => {
					const rows = due(cutoff);
					configureAlarm({ leader: () => false });
					return rows;
				});
				await _pollAlarms();
				expect(fire).not.toHaveBeenCalled();
				expect(store.get('head')).not.toBeNull();
			});

			it('discards a page read across an HMR reset', async () => {
				store.seed('head', 1, meta);
				const due = store.due.getMockImplementation();
				store.due.mockImplementationOnce(cutoff => {
					const rows = due(cutoff);
					_resetAlarms();
					_resumeAlarms();
					return rows;
				});
				await _pollAlarms();
				expect(fire).not.toHaveBeenCalled();
				expect(store.due).toHaveBeenCalledOnce();
				await _pollAlarms();
				expect(fire).toHaveBeenCalledOnce();
			});

			it('does not restore a stale cursor when an overlapping poll has reached the end', async () => {
				const paused = Promise.withResolvers();
				const resume = Promise.withResolvers();
				const due = store.due.getMockImplementation();
				store.due.mockImplementation(async (...args) => {
					const rows = due(...args);
					if (store.due.mock.calls.length === 50) {
						paused.resolve();
						await resume.promise;
					}
					return rows;
				});
				store.seed('tail', 12, meta);
				const first = _pollAlarms();
				try {
					await paused.promise;
					await _pollAlarms();
					await _pollAlarms();
					expect(fire).toHaveBeenCalledOnce();
					expect(store.get('tail')).toBeNull();
				} finally {
					resume.resolve();
					await first;
				}
				store.seed('head', 1, meta);
				await _pollAlarms();
				expect(store.get('head')).toBeNull();
				expect(fire).toHaveBeenCalledTimes(2);
			});
		});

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
			// A non-leader's precise fire must not return at the leader gate: that
			// would leave only the recovery sweep, which drops any alarm later than
			// misfireMs, so a healthy cluster would silently drop most misfire-guarded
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
		function createFakeTimers() {
			const timers = [];
			const clockChecks = new Set();
			return {
				timers,
				clockChecks,
				checkClock() { for (const check of clockChecks) check(); },
				env: {
					setInterval(callback) {
						if (callback.name === '_tickAlarmClock') clockChecks.add(callback);
						return callback;
					},
					clearInterval(callback) { clockChecks.delete(callback); },
					set(callback, delay) {
						const timer = { callback, delay, cleared: false };
						timers.push(timer);
						return timer;
					},
					clear(timer) {
						if (!timer) return;
						timer.cleared = true;
						const index = timers.indexOf(timer);
						if (index !== -1) timers.splice(index, 1);
					}
				}
			};
		}

		it.each(['memory', 'durable'])('waits for the wall deadline before a %s timer can fire', async (mode) => {
			const store = mode === 'durable' ? memStore() : null;
			const claim = store ? vi.spyOn(store, 'claim') : null;
			if (store) configureAlarm({ store });
			let now = 100;
			const { timers, env } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => now }, timers: env });
			try {
				const fire = vi.fn();
				const ctx = alarmCtx('room:clock', fire);
				await ctx.setAlarm(110);
				expect(timers[0].delay).toBe(10);
				now = 109;
				await timers.shift().callback();
				expect(fire).not.toHaveBeenCalled();
				if (claim) expect(claim).not.toHaveBeenCalled();
				expect(ctx.getAlarm()).toBe(110);
				expect(timers).toHaveLength(1);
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

		it.each(['memory', 'durable'])('retimes an early %s alarm after a transient backward clock step', async (mode) => {
			const store = mode === 'durable' ? memStore() : null;
			const claim = store ? vi.spyOn(store, 'claim') : null;
			if (store) configureAlarm({ store });
			const origin = 10_000_000;
			const at = origin + 60_000;
			const step = 2 * 60 * 60 * 1000;
			let wall = origin;
			let elapsed = 0;
			const { timers, env, checkClock, clockChecks } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => wall, monotonic: () => elapsed }, timers: env });
			try {
				const fire = vi.fn();
				const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
				_bindAlarmCtx(ctx, { wireTopic: 'room:transient-step', onAlarm: fire, misfireMs: 5_000 });
				await ctx.setAlarm(at);
				expect(timers[0].delay).toBe(60_000);
				expect(clockChecks.size).toBe(1);

				elapsed = 60_000;
				wall = at - step;
				await timers.shift().callback();
				expect(fire).not.toHaveBeenCalled();
				if (claim) expect(claim).not.toHaveBeenCalled();
				const rearmed = timers[0];
				expect(rearmed.delay).toBe(step);

				// A sustained step shares the clock check without per-alarm wakes.
				elapsed += 1_000;
				wall += 1_000;
				checkClock();
				expect(timers).toEqual([rearmed]);

				elapsed += 1_000;
				wall = at + 2_000;
				checkClock();
				expect(rearmed.cleared).toBe(true);
				expect(timers[0].delay).toBe(0);
				await timers.shift().callback();
				expect(fire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
					alarm: expect.objectContaining({ at, firedAt: at + 2_000, lateMs: 2_000, recovered: false })
				}));
				checkClock();
				expect(clockChecks.size).toBe(0);
				expect(timers).toHaveLength(0);
			} finally {
				_resetAlarms();
				resetRuntimeEnv();
			}
		});

		it.each(['memory', 'durable without recovery polling'])('retimes an alarm armed during a backward step (%s)', async (mode) => {
			const store = mode === 'memory' ? null : memStore();
			const claim = store ? vi.spyOn(store, 'claim') : null;
			if (store) {
				delete store.due;
				configureAlarm({ store });
			}
			const origin = 10_000_000;
			const at = origin + 60_000;
			let wall = origin;
			let elapsed = 0;
			const { timers, env, checkClock, clockChecks } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => wall, monotonic: () => elapsed }, timers: env });
			try {
				// Arm an existing alarm so the brief step must be detected on arm,
				// even though it ends before any periodic clock sample can see it.
				await alarmCtx('room:future', () => {}).setAlarm(origin + 120_000);
				const fire = vi.fn();
				const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
				_bindAlarmCtx(ctx, { wireTopic: 'room:armed-during-step', onAlarm: fire, misfireMs: 5_000 });
				elapsed = 5_000;
				wall = origin + elapsed - 2 * 60 * 60 * 1000;
				await ctx.setAlarm(at);
				const original = timers.at(-1);
				expect(original.delay).toBe(at - wall);
				expect(clockChecks.size).toBe(1);

				elapsed = 20_000;
				wall = origin + elapsed;
				checkClock();
				expect(original.cleared).toBe(true);
				const corrected = timers.find(timer => timer.delay === at - wall);
				expect(corrected).toBeDefined();
				if (claim) expect(claim).not.toHaveBeenCalled();

				elapsed = 60_000;
				wall = at;
				// Even an obsolete callback with the same pending entry is inert.
				await original.callback();
				expect(fire).not.toHaveBeenCalled();
				await corrected.callback();
				expect(fire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
					alarm: expect.objectContaining({ at, firedAt: at, lateMs: 0, recovered: false })
				}));
				if (claim) expect(claim).toHaveBeenCalledOnce();
			} finally {
				_resetAlarms();
				resetRuntimeEnv();
			}
		});

		it('retimes a pending alarm on a forward step and reports its observed lateness', async () => {
			let wall = 10_000_000;
			let elapsed = 0;
			const at = wall + 60_000;
			const { timers, env, checkClock } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => wall, monotonic: () => elapsed }, timers: env });
			try {
				const fire = vi.fn();
				await alarmCtx('room:clock-forward', fire).setAlarm(at);
				const original = timers[0];
				elapsed = 10_000;
				wall = at + 2_000;
				checkClock();
				expect(original.cleared).toBe(true);
				expect(timers[0].delay).toBe(0);
				await timers.shift().callback();
				expect(fire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
					alarm: expect.objectContaining({ at, firedAt: wall, lateMs: 2_000, recovered: false })
				}));
			} finally {
				_resetAlarms();
				resetRuntimeEnv();
			}
		});

		it('keeps long hops after an early wake and a dev lifecycle resume', async () => {
			const maxDelay = 2147483647;
			const origin = 10_000_000;
			const at = origin + 2 * maxDelay + 60_000;
			let wall = origin;
			let elapsed = 0;
			const { timers, env, checkClock, clockChecks } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => wall, monotonic: () => elapsed }, timers: env });
			try {
				const fire = vi.fn();
				await alarmCtx('room:long-hop-step', fire).setAlarm(at);
				expect(timers[0].delay).toBe(maxDelay);
				elapsed = maxDelay;
				wall = origin + elapsed - 2 * 60 * 60 * 1000;
				await timers.shift().callback();
				expect(timers[0].delay).toBe(maxDelay);
				expect(fire).not.toHaveBeenCalled();

				_stopAlarmPoll();
				expect(clockChecks.size).toBe(0);
				_resumeAlarms();
				expect(timers[0].delay).toBe(maxDelay);
				expect(clockChecks.size).toBe(1);

				elapsed += 10_000;
				wall = origin + elapsed;
				checkClock();
				expect(timers[0].delay).toBe(maxDelay);
				elapsed += maxDelay;
				wall = origin + elapsed;
				await timers.shift().callback();
				expect(timers[0].delay).toBe(50_000);
				wall = at;
				await timers.shift().callback();
				expect(fire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
					alarm: expect.objectContaining({ at, firedAt: at, lateMs: 0, recovered: false })
				}));
			} finally {
				_resetAlarms();
				resetRuntimeEnv();
			}
		});

		it('keeps the observed due time without rearming a claim already in flight', async () => {
			const store = memStore();
			const claimRow = store.claim.bind(store);
			let now = 100;
			let elapsed = 0;
			configureAlarm({ store });
			const { timers, env, checkClock } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => now, monotonic: () => elapsed }, timers: env });
			const claim = vi.spyOn(store, 'claim').mockImplementationOnce((...args) => {
				now = 40;
				checkClock();
				return claimRow(...args);
			});
			try {
				const fire = vi.fn();
				const ctx = alarmCtx('room:claim-step', fire);
				await ctx.setAlarm(110);
				now = 112;
				elapsed = 12;
				await timers.shift().callback();
				expect(claim).toHaveBeenCalledOnce();
				expect(timers).toHaveLength(0);
				expect(fire).toHaveBeenCalledTimes(1);
				expect(fire.mock.calls[0][0].alarm).toMatchObject({ at: 110, firedAt: 112, lateMs: 2, recovered: false });
			} finally {
				_resetAlarms();
				resetRuntimeEnv();
			}
		});

		it.each(['memory', 'durable'])('deleteAlarm after an early wake clears the re-armed timer (%s mode)', async (mode) => {
			const store = mode === 'durable' ? memStore() : null;
			if (store) configureAlarm({ store });
			let now = 100;
			const { timers, env } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => now }, timers: env });
			try {
				const fire = vi.fn();
				const ctx = alarmCtx('room:early-cancel', fire);
				await ctx.setAlarm(110);
				now = 109;
				await timers.shift().callback();
				expect(timers).toHaveLength(1);
				const rearmed = timers[0];
				await ctx.deleteAlarm();
				expect(rearmed.cleared).toBe(true);
				expect(timers).toHaveLength(0);
				expect(ctx.getAlarm()).toBeNull();
				if (store) expect(store.get('room:early-cancel')).toBeNull();
				// Even if a stale callback reference runs after cancellation, it must not fire.
				now = 120;
				await rearmed.callback();
				expect(fire).not.toHaveBeenCalled();
			} finally {
				resetRuntimeEnv();
			}
		});

		it.each(['memory', 'durable'])('setAlarm reschedule after an early wake clears the re-armed timer (%s mode)', async (mode) => {
			const store = mode === 'durable' ? memStore() : null;
			if (store) configureAlarm({ store });
			let now = 100;
			const { timers, env } = createFakeTimers();
			setRuntimeEnv({ clock: { wallEpoch: () => now }, timers: env });
			try {
				const fire = vi.fn();
				const ctx = alarmCtx('room:early-resched', fire);
				await ctx.setAlarm(110);
				now = 109;
				await timers.shift().callback();
				expect(timers).toHaveLength(1);
				const rearmed = timers[0];
				await ctx.setAlarm(200);
				expect(rearmed.cleared).toBe(true);
				expect(timers).toHaveLength(1);
				expect(timers[0].delay).toBe(91);
				if (store) expect(store.get('room:early-resched')).toMatchObject({ at: 200 });
				// Invoking the cleared timer at the old deadline must not fire.
				now = 110;
				await rearmed.callback();
				expect(fire).not.toHaveBeenCalled();
				// Advancing to the rescheduled deadline fires once with the new deadline.
				now = 200;
				await timers.shift().callback();
				expect(fire).toHaveBeenCalledTimes(1);
				expect(fire.mock.calls[0][0].alarm).toMatchObject({ at: 200, firedAt: 200, lateMs: 0, recovered: false });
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
		let diagnostics, restoreSink;
		beforeEach(() => {
			diagnostics = [];
			restoreSink = setOperationalEventSink(record => diagnostics.push(record));
		});
		afterEach(() => restoreSink());

		it('rejects a bad store / leader and requires at least one field', () => {
			expect(() => configureAlarm({})).toThrow(/at least one/);
			let emptyErr;
			try { configureAlarm({ store: {} }); } catch (e) { emptyErr = e; }
			expect(emptyErr).toBeInstanceOf(Error);
			expect(emptyErr.message).toMatch(/incompatible alarm store/);
			expect(emptyErr.message).toMatch(/missing required method\(s\): nextGeneration, get, set, delete, claim, complete, fail/);
			expect(emptyErr.message).toMatch(/missing operator-contract method\(s\): getExecution, executions, requeue/);
			expect(emptyErr.message).toMatch(/\[REALTIME-ERR-ALARM-STORE-CONTRACT\]/);
			expect(emptyErr.message).not.toContain('svelte-adapter-uws-extensions');
			expect(diagnostics).toContainEqual(expect.objectContaining({
				event: 'alarm.store.incompatible',
				severity: 'error',
				attributes: expect.objectContaining({
					errorId: 'REALTIME-ERR-ALARM-STORE-CONTRACT',
					reason: 'missing-methods'
				})
			}));
			expect(() => configureAlarm({ leader: 'x' })).toThrow(/leader must be a function/);
			expect(() => configureAlarm(42)).toThrow(/object or null/);
			expect(() => configureAlarm(null)).not.toThrow();
		});

		it('identifies an uncalled store factory or non-object store without extensions upgrade guidance', () => {
			let fnErr;
			try { configureAlarm({ store: () => memStore() }); } catch (e) { fnErr = e; }
			expect(fnErr).toBeInstanceOf(Error);
			expect(fnErr.message).toMatch(/got function \(call the store factory first\)/);
			expect(fnErr.message).toMatch(/\[REALTIME-ERR-ALARM-STORE-CONTRACT\]/);
			expect(fnErr.message).not.toContain('svelte-adapter-uws-extensions');
			expect(diagnostics.at(-1)).toMatchObject({
				event: 'alarm.store.incompatible',
				attributes: { errorId: 'REALTIME-ERR-ALARM-STORE-CONTRACT', reason: 'not-an-object', receivedType: 'function', missing: [] }
			});

			for (const [bad, expectedType] of [['redis', 'string'], [[], 'array'], [new Map(), 'Map'], [new WeakMap(), 'WeakMap']]) {
				let err;
				try { configureAlarm({ store: bad }); } catch (e) { err = e; }
				expect(err).toBeInstanceOf(Error);
				expect(err.message).toContain(`got ${expectedType}`);
				expect(err.message).not.toContain('svelte-adapter-uws-extensions');
				expect(diagnostics.at(-1)).toMatchObject({
					event: 'alarm.store.incompatible',
					dataClass: 'operational',
					attributes: { reason: 'not-an-object', receivedType: expectedType, missing: [] }
				});
			}

			// Generic KV stores, partial custom stores, and null-prototype objects do not receive the extensions upgrade hint.
			for (const badObj of [Object.create(null), { get() {}, set() {}, delete() {} }, { nextGeneration() {}, set() {}, delete() {} }, { ...memStore(), claim: undefined, requeue: undefined }]) {
				let err;
				try { configureAlarm({ store: badObj }); } catch (e) { err = e; }
				expect(err).toBeInstanceOf(Error);
				expect(err.message).toMatch(/\[REALTIME-ERR-ALARM-STORE-CONTRACT\]/);
				expect(err.message).not.toContain('svelte-adapter-uws-extensions');
				expect(diagnostics.at(-1)).toMatchObject({
					event: 'alarm.store.incompatible',
					dataClass: 'operational',
					attributes: { reason: 'missing-methods' }
				});
			}
		});

		it('leaves prior pollMs and leader unchanged when store validation fails', async () => {
			const validStore = memStore();
			let leaderCalls = 0;
			configureAlarm({ store: validStore, leader: () => { leaderCalls++; return true; }, pollMs: 100000 });
			expect(() => configureAlarm({ store: {}, leader: () => false, pollMs: 5 })).toThrow(/REALTIME-ERR-ALARM-STORE-CONTRACT/);
			// Prior leader must still be active and pollMs must not have been overwritten to 5ms.
			await _pollAlarms();
			expect(leaderCalls).toBeGreaterThan(0);
		});

		it('includes the extensions minimum release only for legacy store shapes', () => {
			const legacyTopicOnly = { set() {}, delete() {}, due() {} };
			let topicErr;
			try { configureAlarm({ store: legacyTopicOnly }); } catch (e) { topicErr = e; }
			expect(topicErr.message).toContain(`svelte-adapter-uws-extensions ${ALARM_STORE_MIN_EXTENSIONS_VERSION}`);
			expect(topicErr.message).toMatch(/missing required method\(s\): nextGeneration, get, claim, complete, fail/);
			expect(topicErr.message).toMatch(/missing operator-contract method\(s\): getExecution, executions, requeue/);
			expect(diagnostics.at(-1)).toMatchObject({
				event: 'alarm.store.incompatible',
				attributes: { reason: 'legacy-store' }
			});

			const legacyGenOnly = { nextGeneration() {}, get() {}, set() {}, delete() {}, due() {} };
			let genErr;
			try { configureAlarm({ store: legacyGenOnly }); } catch (e) { genErr = e; }
			expect(genErr.message).toContain(`svelte-adapter-uws-extensions ${ALARM_STORE_MIN_EXTENSIONS_VERSION}`);
			expect(genErr.message).toMatch(/missing required method\(s\): claim, complete, fail/);
			expect(genErr.message).toMatch(/missing operator-contract method\(s\): getExecution, executions, requeue/);
		});
	});

	describe('recovery poll pagination', () => {
		it('paginates past retained unresolved rows via after cursor to execute later due alarms', async () => {
			const fired = [];
			const stream = live.stream('valid-topic', () => ({}), {
				alarm: { id: 'valid-alarm', onAlarm: () => { fired.push('ran'); } }
			});
			registry.set('alarms/valid', stream);

			const allRows = [
				{ topic: 'poison:1', at: 1000, meta: { alarmId: 'unknown-a', tenantId: null }, generation: '1' },
				{ topic: 'poison:2', at: 1000, meta: { alarmId: 'unknown-b', tenantId: null }, generation: '1' },
				{ topic: 'poison:3', at: 1001, meta: { alarmId: 'unknown-c', tenantId: null }, generation: '1' },
				{ topic: 'valid-topic', at: 1002, meta: { alarmId: 'valid-alarm', path: 'alarms/valid', tenantId: null }, generation: '1' }
			];
			const pageSize = 2;
			const dueCalls = [];
			const completed = [];
			const store = {
				nextGeneration: async () => '1',
				get: async () => null,
				set: async () => true,
				delete: async () => false,
				claim: async (topic) => (topic === 'valid-topic' ? { attempt: 1 } : null),
				complete: async (topic, gen, attempt) => { completed.push([topic, gen, attempt]); return true; },
				fail: async () => true,
				getExecution: async () => null,
				executions: async () => ({ items: [], next: null }),
				requeue: async () => false,
				due: async (nowMs, options) => {
					dueCalls.push(options ?? null);
					const after = options?.after;
					const filtered = allRows.filter((r) => {
						if (r.at > nowMs) return false;
						if (!after) return true;
						return r.at > after.fireAt || (r.at === after.fireAt && r.topic > after.topic);
					});
					return filtered.slice(0, pageSize);
				}
			};
			setRuntimeEnv({ clock: { now: () => 5000, monotonic: () => 5000, wallEpoch: () => 5000 } });
			try {
				configureAlarm({ store, pollMs: 60000 });
				await _pollAlarms();
				expect(fired).toEqual(['ran']);
				expect(completed).toEqual([['valid-topic', '1', 1]]);
				expect(dueCalls).toEqual([
					null,
					{ after: { fireAt: 1000, topic: 'poison:2' } },
					{ after: { fireAt: 1002, topic: 'valid-topic' } }
				]);
			} finally {
				registry.delete('alarms/valid');
				resetRuntimeEnv();
			}
		});

		it('stops immediately when a 1-arg custom store ignores after cursor and repeats seen rows', async () => {
			let dueCount = 0;
			const store = {
				nextGeneration: async () => '1',
				get: async () => null,
				set: async () => true,
				delete: async () => false,
				claim: async () => null,
				complete: async () => true,
				fail: async () => true,
				getExecution: async () => null,
				executions: async () => ({ items: [], next: null }),
				requeue: async () => false,
				due: async () => {
					dueCount++;
					return [{ topic: 'poison:only', at: 1000, meta: { alarmId: 'missing', tenantId: null }, generation: '1' }];
				}
			};
			setRuntimeEnv({ clock: { now: () => 5000, monotonic: () => 5000, wallEpoch: () => 5000 } });
			try {
				configureAlarm({ store, pollMs: 60000 });
				await _pollAlarms();
				expect(dueCount).toBe(2);
			} finally {
				resetRuntimeEnv();
			}
		});

		it('caps recovery pagination per tick when a store continuously produces unseen rows', async () => {
			let dueCount = 0;
			const store = {
				nextGeneration: async () => '1',
				get: async () => null,
				set: async () => true,
				delete: async () => false,
				claim: async () => null,
				complete: async () => true,
				fail: async () => true,
				getExecution: async () => null,
				executions: async () => ({ items: [], next: null }),
				requeue: async () => false,
				due: async () => {
					dueCount++;
					return [{ topic: 'poison:' + dueCount, at: 1000 + dueCount, meta: { alarmId: 'missing', tenantId: null }, generation: '1' }];
				}
			};
			setRuntimeEnv({ clock: { now: () => 100000, monotonic: () => 100000, wallEpoch: () => 100000 } });
			try {
				configureAlarm({ store, pollMs: 60000 });
				await _pollAlarms();
				expect(dueCount).toBe(50);
			} finally {
				resetRuntimeEnv();
			}
		});
	});
});
