// A sliding window hands its buckets to `combine` by age, also after the ring
// of buckets has wrapped, so a combine where the last value wins keeps the
// newest one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	live,
	combineMerge,
	combineSum,
	setCronPlatform,
	__registerAggregate,
	_activateDerived,
	_resetAggregates,
	_prepareHmr,
	_restoreHmr
} from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';

const SLIDE = 300;
let platform;

beforeEach(() => {
	vi.useFakeTimers({ now: 0 });
	platform = mockPlatform();
});
afterEach(() => {
	_resetAggregates();
	setCronPlatform(null);
	vi.useRealTimers();
});

function register(reducers) {
	const stats = live.aggregate('order:src', reducers, {
		topic: 'order:out', windows: { w: { type: 'sliding', durationMs: 3 * SLIDE, slideMs: SLIDE } }
	});
	__registerAggregate('order/agg', stats);
	_activateDerived(platform);
	setCronPlatform(platform);
	return stats;
}
const latest = () => platform.published.filter((p) => p.topic === 'order:out:w').at(-1).data;

describe('sliding window combine order', () => {
	it('keeps the newest value of a key over two turns of the ring', () => {
		register({
			last: { init: () => ({}), reduce: (acc, _event, data) => ({ ...acc, [data.key]: data.value }), combine: combineMerge },
			total: { init: () => 0, reduce: (acc) => acc + 1, combine: combineSum }
		});
		const seen = [];
		for (let k = 1; k <= 7; k++) {
			platform.publish('order:src', 'set', { key: 'k', value: k });
			seen.push(latest().last.k);
			vi.advanceTimersByTime(SLIDE);
		}
		expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
		// The window still holds the last two values; what slides out is the oldest.
		expect(latest()).toEqual({ last: { k: 7 }, total: 2 });
		vi.advanceTimersByTime(2 * SLIDE);
		expect(latest()).toEqual({ last: {}, total: 0 });
	});

	it('passes every bucket to combine, oldest first', () => {
		register({ log: { init: () => [], reduce: (acc, _event, data) => [...acc, data], combine: (...buckets) => buckets } });
		for (let k = 1; k <= 5; k++) {
			platform.publish('order:src', 'set', k);
			if (k < 5) vi.advanceTimersByTime(SLIDE);
		}
		expect(latest().log).toEqual([[3], [4], [5]]);
	});

	it('gives a subscriber that joins after the wrap the same value', async () => {
		const stats = register({ last: { init: () => ({}), reduce: (_acc, _event, data) => ({ k: data }), combine: combineMerge } });
		for (let k = 1; k <= 5; k++) {
			platform.publish('order:src', 'set', k);
			if (k < 5) vi.advanceTimersByTime(SLIDE);
		}
		expect(await stats.__windowStreams.w({})).toEqual({ last: { k: 5 } });
	});

	it('preserves oldest-first bucket order after saving and restoring window state across a wrap', async () => {
		const stats = register({
			last: { init: () => ({}), reduce: (acc, _event, data) => ({ ...acc, k: data }), combine: combineMerge },
			log: { init: () => [], reduce: (acc, _event, data) => [...acc, data], combine: (...buckets) => buckets }
		});
		for (let k = 1; k <= 4; k++) {
			platform.publish('order:src', 'set', k);
			if (k < 4) vi.advanceTimersByTime(SLIDE);
		}
		// Ring has wrapped once (bucketIndex = 0 holds 4, oldest is 2 then 3).
		const snap = _prepareHmr();
		_restoreHmr(snap);
		_activateDerived(platform);
		setCronPlatform(platform);

		expect(await stats.__windowStreams.w({})).toEqual({ last: { k: 4 }, log: [[2], [3], [4]] });
		vi.advanceTimersByTime(SLIDE);
		platform.publish('order:src', 'set', 5);
		expect(latest()).toEqual({ last: { k: 5 }, log: [[3], [4], [5]] });
	});
});
