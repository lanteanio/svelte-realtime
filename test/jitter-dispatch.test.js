import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createJitterDispatch } from '../src/client/jitter-dispatch.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';

// Drive the client runtime seam: a controllable RNG (so the rolled delay is
// deterministic) + a manual timer registry (so we fire/clear on demand).
describe('createJitterDispatch (de-herd dispatch)', () => {
	let timers;
	let nextId;
	let rngValue;
	let clock;
	let applied;

	beforeEach(() => {
		timers = new Map();
		nextId = 1;
		rngValue = 0.5;
		clock = 0;
		applied = [];
		setRuntimeEnv(
			{
				rng: { float: () => rngValue },
				clock: { monotonic: () => clock },
				timers: {
					set: (cb, ms) => { const id = nextId++; timers.set(id, { cb, ms }); return id; },
					clear: (id) => { timers.delete(id); }
				}
			},
			{ force: true }
		);
	});
	afterEach(() => resetRuntimeEnv());

	const apply = (env) => applied.push(env);
	const events = () => applied.map((e) => e.event);
	const onlyTimer = () => [...timers.values()][0];
	const fireAll = () => { for (const [id, t] of [...timers]) { timers.delete(id); t.cb(); } };

	it('dispatches a non-jittered frame immediately', () => {
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'a' });
		dispatch({ event: 'b', j: 0 });
		expect(events()).toEqual(['a', 'b']);
		expect(timers.size).toBe(0);
	});

	it('defers a jittered frame by random()*j and fires on the timer', () => {
		rngValue = 0.5;
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'x', j: 1000 });
		expect(applied).toEqual([]); // not applied yet
		expect(timers.size).toBe(1);
		expect(onlyTimer().ms).toBe(500); // 0.5 * 1000
		fireAll();
		expect(events()).toEqual(['x']);
	});

	it('clamps the honored window to 60000ms', () => {
		rngValue = 0.9999;
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'big', j: 999999 });
		expect(onlyTimer().ms).toBeCloseTo(0.9999 * 60000, 5);
		expect(onlyTimer().ms).toBeLessThanOrEqual(60000);
	});

	it('holds later frames behind a pending deferral and flushes them in arrival order (FIFO)', () => {
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'A', j: 1000 }); // defers
		dispatch({ event: 'B' }); // held, NOT applied now
		dispatch({ event: 'C', j: 5000 }); // held, does NOT start its own timer
		expect(applied).toEqual([]);
		expect(timers.size).toBe(1); // only A's timer
		fireAll();
		expect(events()).toEqual(['A', 'B', 'C']); // arrival order preserved
	});

	it('clear() drops a pending deferral (held frames never apply, timer cleared)', () => {
		const { dispatch, clear } = createJitterDispatch(apply);
		dispatch({ event: 'A', j: 1000 });
		dispatch({ event: 'B' });
		clear();
		expect(timers.size).toBe(0);
		fireAll(); // nothing left to fire
		expect(applied).toEqual([]);
	});

	it('the frame that brings the hold queue to 1024 flushes it immediately + clears the timer', () => {
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'first', j: 1000 }); // defers, queue=[first]
		for (let i = 0; i < 1022; i++) dispatch({ event: 'n' + i });
		expect(applied.length).toBe(0); // 1023 held
		expect(timers.size).toBe(1);
		dispatch({ event: 'n1022' }); // the 1024th held -> flush, in order
		expect(applied.length).toBe(1024);
		expect(applied[0].event).toBe('first');
		expect(applied[applied.length - 1].event).toBe('n1022');
		expect(timers.size).toBe(0); // pending timer was cleared on overflow flush
		dispatch({ event: 'n1023' }); // nothing held any more: applies at once
		expect(applied[applied.length - 1].event).toBe('n1023');
	});

	it('applies the opening jittered frame immediately if it exceeds the budget', () => {
		const { dispatch, holding } = createJitterDispatch(apply);
		dispatch({ event: 'oversized', j: 1000, data: 'x'.repeat(4 * 1024 * 1024) });
		expect(events()).toEqual(['oversized']);
		expect(holding()).toBe(false);
		expect(timers.size).toBe(0);
	});

	it('accounts for successors immediately when the rolled delay is at least 100 ms', () => {
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'start', j: 1000 });
		dispatch({ event: 'big', data: 'x'.repeat(4 * 1024 * 1024) });
		expect(events()).toEqual(['start', 'big']);
		expect(timers.size).toBe(0);
	});

	it('the next clock checkpoint at 100 ms accounts for earlier payloads and flushes an oversized backlog in order', () => {
		const { dispatch } = createJitterDispatch(apply);
		const text = 'z'.repeat(512 * 1024);
		dispatch({ event: 'first', j: 100 });
		for (let i = 0; i < 7; i++) dispatch({ event: 'big' + i, data: text });
		clock = 99;
		dispatch({ event: 'big7', data: text });
		expect(applied.length).toBe(0);
		expect(timers.size).toBe(1);
		clock = 100;
		for (let i = 0; i < 8; i++) dispatch({ event: 'waiting' });
		expect(applied.length).toBe(0);
		dispatch({ event: 'overdue' });
		expect(events()).toEqual(['first', 'big0', 'big1', 'big2', 'big3', 'big4', 'big5', 'big6', 'big7', ...Array(8).fill('waiting'), 'overdue']);
		expect(timers.size).toBe(0);
		// The estimate starts over with the next deferral.
		dispatch({ event: 'second', j: 1000 });
		for (let i = 0; i < 7; i++) dispatch({ event: 'again' + i, data: text });
		expect(applied.length).toBe(18);
	});

	it('weighs a deferred successor once and includes later arrivals without rescanning it', () => {
		const { dispatch } = createJitterDispatch(apply);
		const read = vi.fn(() => 'short');
		dispatch({ event: 'start', j: 100 });
		dispatch({ event: 'a', data: { get text() { return read(); } } });
		expect(read).not.toHaveBeenCalled();
		clock = 100;
		for (let i = 0; i < 15; i++) dispatch({ event: 'waiting' });
		expect(read).not.toHaveBeenCalled();
		dispatch({ event: 'b' });
		expect(read).toHaveBeenCalledTimes(1);
		dispatch({ event: 'big', data: 'x'.repeat(4 * 1024 * 1024) });
		expect(events()).toEqual(['start', 'a', ...Array(15).fill('waiting'), 'b', 'big']);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it('a clear() from a frame being flushed leaves the frames held after it unapplied', () => {
		let dispatcher;
		dispatcher = createJitterDispatch((env) => {
			applied.push(env);
			if (env.event === 'refetch') dispatcher.clear();
		});
		dispatcher.dispatch({ event: 'first', j: 1000 });
		dispatcher.dispatch({ event: 'refetch' });
		dispatcher.dispatch({ event: 'stale' });
		fireAll();
		expect(events()).toEqual(['first', 'refetch']);
	});

	it('a held frame that throws is reported and the frames held after it still apply', () => {
		const origReport = globalThis.reportError;
		const reported = [];
		globalThis.reportError = (err) => reported.push(err);
		try {
			const { dispatch } = createJitterDispatch((env) => {
				if (env.event === 'bad') throw new Error('bad frame');
				applied.push(env);
			});
			dispatch({ event: 'first', j: 1000 });
			dispatch({ event: 'bad' });
			dispatch({ event: 'after' });
			fireAll();
			expect(events()).toEqual(['first', 'after']);
			expect(reported.map((e) => e.message)).toEqual(['bad frame']);
		} finally {
			if (origReport === undefined) delete globalThis.reportError; else globalThis.reportError = origReport;
		}
	});

	it('without reportError, a held frame that throws is printed and the frames held after it still apply', () => {
		const origReport = globalThis.reportError;
		delete globalThis.reportError;
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { dispatch } = createJitterDispatch((env) => {
				if (env.event === 'bad') throw new Error('bad frame');
				applied.push(env);
			});
			dispatch({ event: 'first', j: 1000 });
			dispatch({ event: 'bad' });
			dispatch({ event: 'after' });
			fireAll();
			expect(events()).toEqual(['first', 'after']);
			expect(printed).toHaveBeenCalledTimes(1);
			expect(printed.mock.calls[0][1].message).toBe('bad frame');
		} finally {
			printed.mockRestore();
			if (origReport !== undefined) globalThis.reportError = origReport;
		}
	});

	it('an arrival from the first callback follows older items, and the final callback can open another jitter window', () => {
		const { dispatch } = createJitterDispatch((env) => {
			apply(env);
			if (env.event === 'A') dispatch({ event: 'C' });
			if (env.event === 'C') dispatch({ event: 'D', j: 2000 });
		});
		dispatch({ event: 'A', j: 1000 });
		dispatch({ event: 'B' });
		fireAll();
		expect(events()).toEqual(['A', 'B', 'C']);
		expect(onlyTimer().ms).toBe(1000);
		fireAll();
		expect(events()).toEqual(['A', 'B', 'C', 'D']);
	});

	it('a fresh deferral starts after a flush (state resets)', () => {
		const { dispatch } = createJitterDispatch(apply);
		dispatch({ event: 'A', j: 1000 });
		fireAll();
		expect(events()).toEqual(['A']);
		// second jittered frame defers independently
		dispatch({ event: 'B', j: 2000 });
		expect(onlyTimer().ms).toBe(1000); // 0.5 * 2000
		fireAll();
		expect(events()).toEqual(['A', 'B']);
	});
});
