import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _activateDerived, _prepareHmr, _resetReplayRouting, live, publish } from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';

const TEN_SECONDS = 10_000;
let platform, stored, reads, next = 0;

/** A shared buffer whose reads and writes answer when the test says so. */
function sharedBuffer() {
	const pending = { reads: [], writes: [] };
	const later = (list, answer) => new Promise((resolve, reject) => list.push({ resolve: () => resolve(answer()), reject }));
	return {
		pending, held: false,
		since(topic) {
			reads++;
			const answer = [...stored];
			return this.held ? later(pending.reads, () => answer) : Promise.resolve(answer);
		},
		async publish(target, topic, event, data) {
			const store = () => {
				stored = [{ seq: stored.length + 1, topic, event, data: structuredClone(data) }];
				return { outcome: 'committed', persisted: true, broadcasted: true };
			};
			return this.held ? later(pending.writes, store) : store();
		},
		// Marks a store outside this process, as in the Redis and Postgres ones.
		async read(topic) { return { entries: await this.since(topic) }; },
		publishOutcome(...args) { return this.publish(...args); }
	};
}

const settle = () => vi.advanceTimersByTimeAsync(0);
/** Store a value that another server set, without its event arriving here. */
const missed = (data) => { stored = [{ seq: 1, event: 'set', data }]; };
const flag = (value, options) => live.flag('refresh:' + ++next, value, options);

beforeEach(() => {
	_resetReplayRouting();
	vi.useFakeTimers();
	platform = mockPlatform();
	platform.replay = sharedBuffer();
	stored = [];
	reads = 0;
	_activateDerived(platform);
});
afterEach(() => {
	_prepareHmr();
	vi.useRealTimers();
});

describe('flag.get()', () => {
	it('catches up with a set that did not arrive, with one read per interval', async () => {
		const on = flag(true);
		for (let i = 0; i < 1000; i++) expect(on.get()).toBe(true);
		await settle();
		expect(reads).toBe(1);
		missed(false);
		await vi.advanceTimersByTimeAsync(TEN_SECONDS - 1);
		expect(on.get()).toBe(true);
		expect(reads).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		for (let i = 0; i < 1000; i++) on.get();
		await settle();
		expect(on.get()).toBe(false);
		expect(reads).toBe(2);
	});

	it.each([['no replay store', {}], ['a flag without replay', { replay: false }], ['the in-memory plugin', {}]])('does not read with %s', async (kind, options) => {
		const since = vi.fn(() => []);
		if (kind === 'no replay store') delete platform.replay;
		else if (kind === 'the in-memory plugin') platform.replay = Object.assign(createReplay({ size: 5 }), { since });
		const on = flag('here', options);
		on.get();
		await vi.advanceTimersByTimeAsync(TEN_SECONDS);
		on.get();
		await settle();
		expect([reads, since.mock.calls.length, on.get()]).toEqual([0, 0, 'here']);
	});

	it('keeps a set that arrives or is made here while an older value is read', async () => {
		const on = flag('declared');
		const { replay } = platform;
		missed('old');
		replay.held = true;
		on.get();
		on.set('mine');
		expect(on.get()).toBe('mine');
		replay.pending.reads.shift().resolve();
		await settle();
		expect(on.get()).toBe('mine');

		// Its own write is still running, so the buffer still holds the old value.
		await vi.advanceTimersByTimeAsync(2 * TEN_SECONDS);
		expect(on.get()).toBe('mine');
		expect(reads).toBe(1);
		replay.pending.writes.shift().resolve();
		await settle();
		expect(on.get()).toBe('mine');
		expect(reads).toBe(2);

		platform.publish('refresh:' + next, 'set', 'relayed');
		await settle();
		replay.pending.reads.shift().resolve();
		await settle();
		expect(on.get()).toBe('relayed');
	});

	it('waits only for its own write, not for others on their way at the same time', async () => {
		const other = flag(false);
		const on = flag('declared');
		live.stream('refresh:board', async () => [], { replay: true });
		const { replay } = platform;
		const store = replay.publish;
		replay.publish = function (target, topic, ...rest) {
			// Something that this very write sets off publishes too.
			if (topic === 'refresh:' + next && other.get() === false) {
				publish('refresh:board', 'set', 1);
				other.set(true);
			}
			return store.call(this, target, topic, ...rest);
		};
		replay.held = true;
		on.set('mine');
		publish('refresh:' + next, 'touched', { by: 'admin' });
		// The board, the other flag, this one and the last event.
		expect(replay.pending.writes).toHaveLength(4);
		reads = 0;
		on.get();
		expect(reads).toBe(0);
		replay.pending.writes[2].resolve();
		await settle();
		on.get();
		expect(reads).toBe(1);
	});

	it('returns to the stored value when the buffer did not take a set', async () => {
		const on = flag('declared');
		missed('kept');
		platform.replay.held = true;
		on.set('refused');
		platform.replay.pending.writes.shift().reject(new Error('read only'));
		platform.replay.held = false;
		await settle();
		expect(on.get()).toBe('refused');
		await settle();
		expect(on.get()).toBe('kept');
	});

	it('keeps the value when a read fails and tries again after the interval, one read at a time', async () => {
		const on = flag('declared');
		const { replay } = platform;
		missed('new');
		replay.held = true;
		on.get();
		await vi.advanceTimersByTimeAsync(2 * TEN_SECONDS);
		on.get();
		expect(reads).toBe(1);
		replay.pending.reads.shift().reject(new Error('connection lost'));
		await settle();
		replay.held = false;
		expect(on.get()).toBe('declared');
		await settle();
		expect(on.get()).toBe('new');
		expect(reads).toBe(2);
	});

	it('reads again when a read or a write never gets an answer', async () => {
		const on = flag('declared');
		const { replay } = platform;
		missed('first');
		replay.held = true;
		on.get();
		await vi.advanceTimersByTimeAsync(3 * TEN_SECONDS - 1);
		on.get();
		expect(reads).toBe(1);
		missed('second');
		await vi.advanceTimersByTimeAsync(1);
		on.get();
		expect(reads).toBe(2);
		replay.pending.reads[1].resolve();
		await settle();
		// An answer that comes this late is older than the one of the later read.
		replay.pending.reads[0].resolve();
		await settle();
		expect(on.get()).toBe('second');

		on.set('mine');
		await vi.advanceTimersByTimeAsync(3 * TEN_SECONDS - 1);
		expect(on.get()).toBe('mine');
		expect(reads).toBe(2);
		await vi.advanceTimersByTimeAsync(1);
		on.get();
		expect(reads).toBe(3);
		replay.pending.reads[2].resolve();
		await settle();
		expect(on.get()).toBe('second');
	});

	it('ignores other events that an application publishes on the topic', async () => {
		const on = flag('declared');
		stored = [{ seq: 1, event: 'set', data: 'on' }, { seq: 2, event: 'touched', data: { by: 'admin' } }];
		on.get();
		await settle();
		expect([on.get(), await on.getLatest()]).toEqual(['on', 'on']);
		stored = stored.slice(1);
		await vi.advanceTimersByTimeAsync(TEN_SECONDS);
		on.get();
		await settle();
		expect([on.get(), await on.getLatest()]).toEqual(['on', 'on']);
	});

	it('returns the same object while the buffer holds the same value', async () => {
		const plan = { name: 'beta', limits: [1, 2] };
		const on = flag(null);
		on.set(plan);
		await settle();
		for (let i = 0; i < 3; i++) {
			expect(on.get()).toBe(plan);
			await vi.advanceTimersByTimeAsync(TEN_SECONDS);
		}
		missed({ name: 'beta', limits: [1, 2, 3] });
		on.get();
		await settle();
		const read = on.get();
		expect(read).toEqual({ name: 'beta', limits: [1, 2, 3] });
		stored = structuredClone(stored);
		await vi.advanceTimersByTimeAsync(TEN_SECONDS);
		on.get();
		await settle();
		expect(on.get()).toBe(read);
		expect(reads).toBeGreaterThanOrEqual(4);
	});
});
