import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import {
	live,
	realtime,
	combineSum,
	combineMax,
	__registerAggregate,
	__registerEffect,
	_activateDerived,
	_prepareHmr,
	_resetAggregates,
	setBus,
	setOperationalEventSink,
	setCronPlatform,
	configureForget,
	_resetForget
} from '../src/server.js';
import { state } from '../src/server/state.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { createTestEnv } from '../src/testing.js';

function makeRecordingBus() {
	const relays = [];
	const bus = {
		relays,
		wrap(surrogate) {
			return {
				publish(topic, event, data, opts) {
					relays.push({ topic, event, data });
					return surrogate.publish(topic, event, data, opts);
				}
			};
		}
	};
	return bus;
}

describe('aggregate cluster bus isolation and unchanged sliding-window suppression', () => {
	beforeEach(() => {
		_prepareHmr();
		_resetAggregates();
		_resetForget();
		setBus(null);
		setCronPlatform(null);
		state.privacySecret = null;
	});

	afterEach(() => {
		_prepareHmr();
		_resetAggregates();
		_resetForget();
		setBus(null);
		setCronPlatform(null);
		state.privacySecret = null;
		realtime({ aggregateGenerationStore: null });
		vi.useRealTimers();
	});

	it('keeps opted-in single-state, windowed, debounced, boundary, and slide outputs local', async () => {
		vi.useFakeTimers({ now: 0 });
		const bus = makeRecordingBus();
		setBus(bus);

		const single = live.aggregate('src:events', {
			total: { init: () => 0, reduce: (acc, e) => e === 'add' ? acc + 1 : acc }
		}, { topic: 'out:single', forget: 'retain', relayOutput: false });

		const debounced = live.aggregate('src:events', {
			total: { init: () => 0, reduce: (acc, e) => e === 'add' ? acc + 1 : acc }
		}, { topic: 'out:debounced', debounce: 50, forget: 'retain', relayOutput: false });

		const windowed = live.aggregate('src:events', {
			count: { init: () => 0, reduce: (acc, e) => e === 'add' ? acc + 1 : acc, combine: combineSum }
		}, {
			topic: 'out:win',
			relayOutput: false,
			forget: 'retain',
			windows: {
				lifetime: { type: 'lifetime' },
				tumbling: { type: 'tumbling', durationMs: 1000, anchor: 0 },
				sliding: { type: 'sliding', durationMs: 1000, slideMs: 250 }
			}
		});

		const chained = live.aggregate('out:win:lifetime', {
			seen: { init: () => 0, reduce: (acc, _e, data) => data.count * 10 }
		}, { topic: 'out:chained', forget: 'retain', relayOutput: false });

		const effectAlerts = [];
		const fx = live.effect(['out:win:lifetime'], async (_event, data, plat) => {
			effectAlerts.push(data.count);
			plat.publish('alerts:high', 'notice', { count: data.count });
		});

		__registerAggregate('agg/single', single);
		__registerAggregate('agg/debounced', debounced);
		__registerAggregate('agg/windowed', windowed);
		__registerAggregate('agg/chained', chained);
		__registerEffect('fx/alerts', fx);

		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		// One source event fires all aggregates, chained aggregate, and downstream effect.
		platform.publish('src:events', 'add', {});
		await vi.advanceTimersByTimeAsync(1100);

		const localTopics = new Set(platform.published.map(p => p.topic));
		expect(localTopics.has('out:single')).toBe(true);
		expect(localTopics.has('out:debounced')).toBe(true);
		expect(localTopics.has('out:win:lifetime')).toBe(true);
		expect(localTopics.has('out:win:tumbling')).toBe(true);
		expect(localTopics.has('out:win:sliding')).toBe(true);
		expect(localTopics.has('out:chained')).toBe(true);
		expect(localTopics.has('alerts:high')).toBe(true);
		expect(effectAlerts).toEqual([1]);

		// Sliding window decayed to 0 after eviction.
		const slidingVals = platform.published.filter(p => p.topic === 'out:win:sliding').map(p => p.data.count);
		expect(slidingVals).toEqual([1, 0]);

		// Bus ONLY carried the source event and the user effect's alert publish -
		// ZERO envelopes for any aggregate output topic.
		expect(bus.relays.map(r => r.topic)).toEqual(['src:events', 'alerts:high']);
		// Aggregate outputs also pass { seq: false, relay: false } to the adapter
		// so multi-worker IPC never echoes sibling worker copies either.
		for (const frame of platform.published.filter(p => p.topic.startsWith('out:'))) {
			expect(frame.options).toEqual({ seq: false, relay: false });
		}
	});

	it('keeps a worker erasure reset local when normal updates relay', async () => {
		const bus = makeRecordingBus();
		setBus(bus);

		const store = {
			namespace: 'ns-reset',
			issueErasure: async () => ({ namespace: 'ns-reset', sequence: '1' }),
			readGeneration: async () => ({ namespace: 'ns-reset', sequence: '0' }),
			advanceGeneration: async (_t, tok) => tok
		};
		realtime({ aggregateGenerationStore: store });
		try {
			const agg = live.aggregate('src:erase', {
				count: { init: () => 0, reduce: acc => acc + 1 }
			}, { topic: 'out:erase', forget: 'reset' });
			__registerAggregate('agg/erase', agg);

			const platform = mockPlatform();
			_activateDerived(platform);
			setCronPlatform(platform);
			configureForget({ platform });
			await agg();

			platform.publish('src:erase', 'add', {});
			await live.forget('u1', { scope: 'worker', aggregateErasure: { namespace: 'ns-reset', sequence: '1' } });

			const localOut = platform.published.filter(p => p.topic === 'out:erase').map(p => p.data.count);
			expect(localOut).toEqual([1, 0]);
			expect(bus.relays.map(r => r.topic)).toEqual(['src:erase', 'out:erase']);
			expect(bus.relays.at(-1).data).toEqual({ count: 1 });
		} finally {
			_resetAggregates();
			setBus(null);
			realtime({ aggregateGenerationStore: null });
		}
	});

	it('relays synchronous downstream derived publishes and preserves Object.create facades, post-wrap spies, and unwrapped mocks', async () => {
		const bus = makeRecordingBus();
		setBus(bus);

		const env = createTestEnv();
		try {
			const basePlatform = env.platform;
			_activateDerived(basePlatform);
			const spyCalls = [];
			const origPublish = basePlatform.publish.bind(basePlatform);
			basePlatform.publish = (topic, event, data, opts) => {
				spyCalls.push({ topic, event, opts });
				return origPublish(topic, event, data, opts);
			};
			const facade = Object.create(basePlatform);

			let derivedRuns = 0;
			const agg = live.aggregate('src:sync-down', {
				count: { init: () => 0, reduce: acc => acc + 1 }
			}, { topic: 'out:sync-down', forget: 'retain', relayOutput: false });
			const derived = live.derived(['out:sync-down'], () => {
				derivedRuns++;
				if (derivedRuns > 1) {
					// Synchronous publish before any await must still relay onto the bus.
					facade.publish('user:sync-relay', 'ping', { run: derivedRuns });
				}
				return derivedRuns;
			});
			env.register('stats', { agg, syncDown: derived });

			const client = env.connect();
			const sub = client.subscribe('stats/syncDown');
			await sub.waitFor(v => v === 1);

			facade.publish('src:sync-down', 'add', {});
			await sub.waitFor(v => v === 2);

			// Post-wrap spy observed the aggregate publish with { seq: false, relay: false }.
			const aggSpy = spyCalls.filter(c => c.topic === 'out:sync-down');
			expect(aggSpy).toHaveLength(1);
			expect(aggSpy[0].opts).toEqual({ seq: false, relay: false });

			// Bus carried the source event, the synchronous downstream user publish, and the derived output -
			// NOT the aggregate output.
			expect(bus.relays.map(r => r.topic)).toEqual(['src:sync-down', 'user:sync-relay', 'stats/syncDown']);

			// Unwrapped mock platform fallback still delivers with { seq: false, relay: false }.
			const unwrapped = mockPlatform();
			setCronPlatform(unwrapped);
			vi.useFakeTimers({ now: 0 });
			const standalone = live.aggregate('src:unwrapped', {
				count: { init: () => 0, reduce: acc => acc + 1 }
			}, {
				topic: 'out:unwrapped',
				relayOutput: false,
				forget: 'retain',
				windows: { w: { type: 'tumbling', durationMs: 1000, anchor: 0 } }
			});
			__registerAggregate('agg/unwrapped', standalone);
			vi.advanceTimersByTime(1000);
			expect(unwrapped.published.filter(p => p.topic === 'out:unwrapped:w').map(p => p.options))
				.toEqual([{ seq: false, relay: false }]);
		} finally {
			env.cleanup();
		}
	});

	it('skips non-privacy sliding-window publishes on idle and unchanged slides, and preserves pending debounced output', () => {
		vi.useFakeTimers({ now: 0 });
		const fn = live.aggregate('events:slide', {
			count: {
				init: () => 0,
				reduce: (acc, e, d) => e === 'add' ? acc + (d?.n ?? 1) : acc,
				combine: combineSum
			},
			peak: {
				init: () => 0,
				reduce: (acc, e, d) => e === 'add' ? Math.max(acc, d?.v ?? 0) : acc,
				combine: combineMax
			}
		}, {
			topic: 'events:slide:agg',
			forget: 'retain',
			windows: {
				w: { type: 'sliding', durationMs: 1000, slideMs: 250 },
				deb: { type: 'sliding', durationMs: 1000, slideMs: 250, debounce: 100 }
			}
		});

		__registerAggregate('agg/slide-quiet', fn);
		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		const wPubs = () => platform.published.filter(p => p.topic === 'events:slide:agg:w').map(p => p.data);
		const debPubs = () => platform.published.filter(p => p.topic === 'events:slide:agg:deb').map(p => p.data);

		// Idle for 10 slides -> zero publishes on either window.
		vi.advanceTimersByTime(2500);
		expect(wPubs()).toEqual([]);
		expect(debPubs()).toEqual([]);

		// Event at t=2700 (50ms before the next slide at t=2750):
		// w publishes immediately; deb schedules a 100ms debounce for t=2800.
		vi.advanceTimersByTime(200);
		platform.publish('events:slide', 'add', { n: 1, v: 5 });
		expect(wPubs()).toEqual([{ count: 1, peak: 5 }]);
		expect(debPubs()).toEqual([]);

		// Slide at t=2750 evicts an empty bucket -> combined value unchanged ->
		// w does NOT republish, and deb's pending debounce timer is NOT cancelled.
		vi.advanceTimersByTime(50);
		expect(wPubs()).toEqual([{ count: 1, peak: 5 }]);
		expect(debPubs()).toEqual([]);

		// At t=2800, deb's pending debounced publish lands.
		vi.advanceTimersByTime(50);
		expect(debPubs()).toEqual([{ count: 1, peak: 5 }]);

		// Two more unchanged slides (t=3000, t=3250) -> zero publishes.
		vi.advanceTimersByTime(500);
		expect(wPubs()).toEqual([{ count: 1, peak: 5 }]);
		expect(debPubs()).toEqual([{ count: 1, peak: 5 }]);

		// Fourth slide after the event (t=3500) evicts the bucket containing count=1 ->
		// both windows publish the decayed { count: 0, peak: 0 } exactly once.
		vi.advanceTimersByTime(250);
		expect(wPubs()).toEqual([{ count: 1, peak: 5 }, { count: 0, peak: 0 }]);
		expect(debPubs()).toEqual([{ count: 1, peak: 5 }, { count: 0, peak: 0 }]);

		// Idle again for 10 slides -> zero further publishes.
		vi.advanceTimersByTime(2500);
		expect(wPubs()).toHaveLength(2);
		expect(debPubs()).toHaveLength(2);
	});

	it('cancels a pending debounce timer when a changing slide supersedes it', () => {
		vi.useFakeTimers({ now: 0 });
		const fn = live.aggregate('events:deb-cancel', {
			count: {
				init: () => 0,
				reduce: (acc, _e, d) => acc + (d?.n ?? 1),
				combine: combineSum
			}
		}, {
			topic: 'events:deb-cancel:agg',
			forget: 'retain',
			windows: { deb: { type: 'sliding', durationMs: 500, slideMs: 250, debounce: 100 } }
		});
		__registerAggregate('agg/deb-cancel', fn);

		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		// Populate bucket 0 with 5 at t=0, wait for debounced publish at t=100.
		platform.publish('events:deb-cancel', 'add', { n: 5 });
		vi.advanceTimersByTime(100);
		expect(platform.published.filter(p => p.topic === 'events:deb-cancel:agg:deb').map(p => p.data.count)).toEqual([5]);

		// Advance to t=450 (bucket 1 active, 50ms before bucket 0 is evicted at t=500).
		// Publish +1 (schedules debounce for t=550, after the changing slide at t=500).
		vi.advanceTimersByTime(350);
		platform.publish('events:deb-cancel', 'add', { n: 1 });
		// At t=500 bucket 0 (5) is evicted: combined value changes 6 -> 1, slide publishes 1 and cancels the t=550 debounce.
		vi.advanceTimersByTime(50);
		expect(platform.published.filter(p => p.topic === 'events:deb-cancel:agg:deb').map(p => p.data.count)).toEqual([5, 1]);
		// Passing t=550 must NOT fire a duplicate debounced publish.
		vi.advanceTimersByTime(100);
		expect(platform.published.filter(p => p.topic === 'events:deb-cancel:agg:deb').map(p => p.data.count)).toEqual([5, 1]);
	});

	it('evicts k-anonymity cohorts on unchanged slides even when the combined value stays identical', async () => {
		vi.useFakeTimers({ now: 0 });
		const priv = live.aggregate('events:priv-shrink', {
			peak: {
				init: () => 0,
				reduce: (acc, _e, d) => Math.max(acc, d?.v ?? 0),
				combine: combineMax
			}
		}, {
			topic: 'events:priv-shrink:agg',
			forget: 'retain',
			privacy: { k: 2, strategy: 'suppress', contributor: d => d?.actor },
			windows: {
				w: {
					type: 'sliding',
					durationMs: 500,
					slideMs: 250
				}
			}
		});
		__registerAggregate('agg/priv-shrink', priv);

		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		// Bucket 0 gets alice (v=10), rotate to bucket 1, bucket 1 gets bob (v=10).
		// Now cohort = {alice, bob} (size 2 >= k=2), peak=10 -> publishes 10 once.
		platform.publish('events:priv-shrink', 'set', { actor: 'alice', v: 10 });
		vi.advanceTimersByTime(250);
		platform.publish('events:priv-shrink', 'set', { actor: 'bob', v: 10 });
		expect(platform.published.filter(p => p.topic === 'events:priv-shrink:agg:w').map(p => p.data.peak)).toEqual([10]);
		// Next slide evicts bucket 0 (alice, v=10): combined peak is still 10 (unchanged -> no publish),
		// AND alice must leave the cohort so only {bob} (size 1 < k=2) remains.
		vi.advanceTimersByTime(250);
		expect(platform.published.filter(p => p.topic === 'events:priv-shrink:agg:w')).toHaveLength(1);
		// A further event from bob alone stays below k=2 (suppressed), proving alice left the cohort.
		platform.publish('events:priv-shrink', 'set', { actor: 'bob', v: 20 });
		expect(platform.published.filter(p => p.topic === 'events:priv-shrink:agg:w')).toHaveLength(1);
		// Adding carol reaches k=2 ({bob, carol}) and releases peak=20.
		platform.publish('events:priv-shrink', 'set', { actor: 'carol', v: 15 });
		expect(platform.published.filter(p => p.topic === 'events:priv-shrink:agg:w').map(p => p.data.peak)).toEqual([10, 20]);
	});

	it('skips publishing when an evicted non-empty bucket leaves the combined max unchanged', () => {
		vi.useFakeTimers({ now: 0 });
		const fn = live.aggregate('events:max', {
			peak: {
				init: () => 0,
				reduce: (acc, _e, d) => Math.max(acc, d.v),
				combine: combineMax
			}
		}, {
			topic: 'events:max:agg',
			forget: 'retain',
			windows: { w: { type: 'sliding', durationMs: 500, slideMs: 250 } }
		});
		__registerAggregate('agg/slide-max', fn);
		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		const pubs = () => platform.published.filter(p => p.topic === 'events:max:agg:w').map(p => p.data.peak);

		platform.publish('events:max', 'set', { v: 10 }); // bucket 0: 10
		vi.advanceTimersByTime(250); // rotate to bucket 1 (evicts empty bucket 1): peak still 10 -> no slide publish
		expect(pubs()).toEqual([10]);

		platform.publish('events:max', 'set', { v: 10 }); // bucket 1: 10
		expect(pubs()).toEqual([10, 10]);

		vi.advanceTimersByTime(250); // evicts bucket 0 (10), bucket 1 still holds 10 -> peak unchanged -> no slide publish
		expect(pubs()).toEqual([10, 10]);

		vi.advanceTimersByTime(250); // evicts bucket 1 (10) -> peak drops to 0 -> publishes 0
		expect(pubs()).toEqual([10, 10, 0]);
	});

	it('handles unencodable reducer output and throwing combine/init safely on slide ticks', () => {
		vi.useFakeTimers({ now: 0 });
		let failCombine = false;
		let failInit = false;
		const fn = live.aggregate('events:edge', {
			big: {
				init: () => {
					if (failInit) throw new Error('init failure');
					return 0n;
				},
				reduce: (acc, _e, d) => acc + BigInt(d.n),
				combine: (...parts) => {
					if (failCombine) throw new Error('combine failure');
					return parts.reduce((a, b) => a + b, 0n);
				}
			}
		}, {
			topic: 'events:edge:agg',
			forget: 'retain',
			windows: { w: { type: 'sliding', durationMs: 500, slideMs: 250 } }
		});
		__registerAggregate('agg/slide-edge', fn);
		const platform = mockPlatform();
		_activateDerived(platform);
		setCronPlatform(platform);

		// BigInt is unencodable by JSON.stringify -> _slideFingerprint yields a fresh Symbol -> publishes safely.
		vi.advanceTimersByTime(250);
		expect(platform.published.filter(p => p.topic === 'events:edge:agg:w')).toHaveLength(1);

		// Throwing combine and throwing init log errors, keep bucket state intact, and leave the timer armed.
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const records = [];
		const restore = setOperationalEventSink(record => { records.push(record); });
		try {
			failCombine = true;
			vi.advanceTimersByTime(250);
			expect(records).toMatchObject([{ event: 'reactive.aggregate.window-failed', attributes: { phase: 'publish' } }]);

			failCombine = false;
			failInit = true;
			vi.advanceTimersByTime(250);
			expect(records).toHaveLength(2);
			expect(records[1]).toMatchObject({ event: 'reactive.aggregate.window-failed', attributes: { phase: 'init' } });
			expect(records[0].attributes.topic.ref).toMatch(/^topic:/);
			expect(records[1].attributes.topic).toEqual(records[0].attributes.topic);
			expect(records[0].message).toBe(records[1].message);
			expect(JSON.stringify(records)).not.toMatch(/events:edge|combine failure|init failure/);
			expect(errSpy).not.toHaveBeenCalled();

			failInit = false;
			vi.advanceTimersByTime(250);
			expect(platform.published.filter(p => p.topic === 'events:edge:agg:w')).toHaveLength(2);
		} finally {
			restore();
			errSpy.mockRestore();
		}
	});

	it('produces one bus envelope per source event and zero aggregate bus envelopes across 3 independent replicas', async () => {
		const workers = [];
		const busEnvelopes = [];
		let reqId = 0;
		const pending = new Map();

		function rpc(worker, payload) {
			const id = ++reqId;
			return new Promise(resolve => {
				pending.set(id, resolve);
				worker.postMessage({ ...payload, id });
			});
		}

		try {
			const tumblingAnchor = 1_700_000_000_000;
			const ready = [];
			for (let i = 0; i < 3; i++) {
				const worker = new Worker(new URL('./helpers/aggregate-window-cluster-worker.mjs', import.meta.url), {
					workerData: { replicaId: i, durationMs: 300, slideMs: 150, tumblingAnchor }
				});
				workers.push(worker);
				ready.push(new Promise((resolve, reject) => {
					worker.on('error', reject);
					worker.on('message', msg => {
						if (msg.type === 'ready') { resolve(); return; }
						if (msg.type === 'bus') {
							busEnvelopes.push(msg);
							for (let j = 0; j < workers.length; j++) {
								if (j !== msg.from) workers[j].postMessage({ type: 'relay', topic: msg.topic, event: msg.event, data: msg.data });
							}
							return;
						}
						if (msg.id && pending.has(msg.id)) {
							const fn = pending.get(msg.id);
							pending.delete(msg.id);
							fn(msg);
						}
					});
				}));
			}
			await Promise.all(ready);

			// Idle period covering multiple 150ms slides -> ZERO bus envelopes and ZERO local frames.
			const idleSnapshots = await Promise.all(workers.map(w => rpc(w, { type: 'advance', ms: 400 })));
			expect(busEnvelopes).toEqual([]);
			for (const snap of idleSnapshots) expect(snap.frames).toEqual([]);

			// Replica 0 publishes ONE source event.
			await rpc(workers[0], { type: 'publish', topic: 'events:view', event: 'view', data: { n: 2 } });

			// The parent forwarded the source event before the sender's ack. The
			// advance command reaches each worker after its source event, and
			// covers both the expiry and several additional idle slides.
			const finalSnapshots = await Promise.all(workers.map(w => rpc(w, { type: 'advance', ms: 750 })));
			for (const snap of finalSnapshots) {
				expect(snap.frames.filter(f => f.topic === 'demos:topk:lifetime').map(f => f.data.count)).toEqual([2]);
				expect(snap.frames.filter(f => f.topic === 'demos:topk:tumbling').map(f => f.data.count)).toEqual([2]);
				expect(snap.frames.filter(f => f.topic === 'demos:topk:sliding').map(f => f.data.count)).toEqual([2, 0]);
			}

			// Exactly ONE bus envelope total (the source event); ZERO aggregate window envelopes on the bus.
			expect(busEnvelopes.map(e => e.topic)).toEqual(['events:view']);
		} finally {
			await Promise.all(workers.map(w => w.terminate()));
		}
	});
});
