// A publish the adapter cannot write, on the adapter's test server in its
// default single-process mode and with two workers: an invalid topic or event
// name is refused inside the call with a stable code, a step that runs after
// the call reports what it cannot send and sends the rest, and the server
// keeps answering in every case.

import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import {
	live,
	realtime,
	publish,
	onError,
	__register,
	__registerAggregate,
	__registerCron,
	__registerEffect,
	_tickCron,
	_clearCron,
	_resetAggregates,
	_resetTransformRegistry,
	_resetRedactRegistry,
	_prepareHmr
} from '../src/server.js';
import { configureAlarm, _pollAlarms, _resetAlarms } from '../src/server/alarm.js';
import { state as serverState } from '../src/server/state.js';
import { _bgInflight } from '../src/server/background-metrics.js';
import { _queueLazy, _resetLazy } from '../src/server/lazy.js';
import { createTestEnv } from '../src/testing.js';
import { mockPlatform, mockContractPlatform } from './helpers/mock-platform.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 10000;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

const circular = () => { const value = {}; value.self = value; return value; };
const BAD_NAMES = { quote: '4"2', backslash: '4\\2', 'line break': '4\n2', surrogate: '4\ud800' };

let server, socket, frames, records, restoreSink, next;

beforeEach(async () => {
	records = [];
	restoreSink = setOperationalEventSink((record) => { records.push(record); });
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'visitor' }) } });
	socket = new WebSocket(server.wsUrl);
	frames = [];
	next = 0;
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		const shared = { topic: frame.topic, event: frame.event };
		if (Array.isArray(frame.events)) for (const entry of frame.events) frames.push({ ...shared, ...entry });
		else frames.push(frame);
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	__register('refusal/feed', live.public(live.stream('feed', async () => [], { merge: 'latest' })));
	await call('refusal/feed', [], { stream: true });
});

afterEach(async () => {
	socket.close();
	await server.close();
	restoreSink();
	_clearCron();
	_resetAggregates();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_prepareHmr();
});

async function call(rpc, args = [], extra = {}) {
	const id = 'c' + (++next);
	socket.send(JSON.stringify({ rpc, id, args, ...extra }));
	return (await until(() => frames.find((f) => f.topic === '__rpc' && f.event === id), 'the reply to ' + rpc)).data;
}

/** Run `handler` as an RPC, then prove that the server still answers and publishes. */
async function run(handler, ...args) {
	__register('refusal/run', live.public(live(handler)));
	__register('refusal/after', live.public(live(async (ctx) => { ctx.publish('feed', 'after', 1); return 'alive'; })));
	const reply = await call('refusal/run', args);
	await sleep(60);
	expect(await call('refusal/after')).toMatchObject({ ok: true, data: 'alive' });
	await until(() => feed().includes('after'), 'a later publish');
	return reply;
}
const feed = () => frames.filter((f) => f.topic === 'feed').map((f) => f.event);
const deferred = () => records.filter((r) => r.event === 'publish.deferred.failed').map((r) => r.attributes);

/** Every helper that takes a topic, an event and data. */
const CALLS = {
	'ctx.publish': (ctx, topic, event, data) => ctx.publish(topic, event, data),
	'ctx.publish with options': (ctx, topic, event, data) => ctx.publish(topic, event, data, { seq: false }),
	'ctx.publish with jitter': (ctx, topic, event, data) => ctx.publish(topic, event, data, { jitterMs: 5 }),
	'ctx.publishThrottled': (ctx, topic, event, data) => ctx.publishThrottled(topic, event, data, 20),
	'ctx.throttle': (ctx, topic, event, data) => ctx.throttle(topic, event, data, 20),
	'ctx.publishDebounced': (ctx, topic, event, data) => ctx.publishDebounced(topic, event, data, 20),
	'ctx.debounce': (ctx, topic, event, data) => ctx.debounce(topic, event, data, 20),
	'ctx.batch(list)': (ctx, topic, event, data) => ctx.batch([{ topic: 'feed', event: 'first', data: 1 }, { topic, event, data }]),
	'ctx.publishBatched': (ctx, topic, event, data) => ctx.publishBatched([{ topic: 'feed', event: 'first', data: 1 }, { topic, event, data }]),
	'ctx.batch(callback)': (ctx, topic, event, data) => ctx.batch(() => { ctx.publish('feed', 'first', 1); ctx.publish(topic, event, data); }),
	'ctx.batch(async callback)': (ctx, topic, event, data) => ctx.batch(async () => { ctx.publish('feed', 'first', 1); await null; ctx.publish(topic, event, data); }),
	'ctx.shared.publish': (ctx, topic, event, data) => ctx.shared.publish(topic, event, data),
	'ctx.shared.publishDebounced': (ctx, topic, event, data) => ctx.shared.publishDebounced(topic, event, data, 20),
	'ctx.tenant().publish': (ctx, topic, event, data) => ctx.tenant('acme').publish(topic, event, data),
	'live.shared.publish': (_ctx, topic, event, data) => live.shared.publish(topic, event, data),
	'publish()': (_ctx, topic, event, data) => publish(topic, event, data)
};

describe('a name the adapter cannot write', () => {
	it.each(Object.keys(CALLS))('%s refuses an invalid topic with INVALID_TOPIC and an invalid event with INVALID_EVENT inside the call', async (name) => {
		const reply = await run(async (ctx, id) => {
			await CALLS[name](ctx, 'room:' + id, 'created', 1);
			return 'sent';
		}, BAD_NAMES.quote);
		expect(reply).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		expect(reply.error).not.toContain(BAD_NAMES.quote);

		const caught = await run(async (ctx, id) => {
			try { await CALLS[name](ctx, 'feed', id, 1); } catch (err) { return { code: err.code, msg: err.message }; }
			return 'sent';
		}, BAD_NAMES.quote);
		expect(caught).toMatchObject({ ok: true, data: { code: 'INVALID_EVENT' } });
		expect(caught.data.msg).not.toContain(BAD_NAMES.quote);
		expect(feed()).not.toContain('first');
		expect(deferred()).toEqual([]);
	});

	it('ctx.signal refuses an invalid event name with INVALID_EVENT and unserializable data with VALIDATION', async () => {
		const badEv = await run(async (ctx) => {
			try { ctx.signal('visitor', BAD_NAMES.quote, 1); } catch (err) { return err.code; }
			return 'sent';
		});
		expect(badEv).toMatchObject({ ok: true, data: 'INVALID_EVENT' });

		const badData = await run(async (ctx) => {
			try { ctx.signal('visitor', 'ping', 1n); } catch (err) { return err.code; }
			return 'sent';
		});
		expect(badData).toMatchObject({ ok: true, data: 'VALIDATION' });
		expect(deferred()).toEqual([]);
	});

	it.each(Object.keys(BAD_NAMES))('refuses a %s in topic and event name', async (kind) => {
		const badTopic = await run(async (ctx) => { ctx.publish('room:' + BAD_NAMES[kind], 'created', 1); });
		expect(badTopic).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		expect(badTopic.error).not.toContain(BAD_NAMES[kind]);

		const badEvent = await run(async (ctx) => { ctx.publish('feed', 'ev:' + BAD_NAMES[kind], 1); });
		expect(badEvent).toMatchObject({ ok: false, code: 'INVALID_EVENT' });
		expect(badEvent.error).not.toContain(BAD_NAMES[kind]);
	});

	it.each([[undefined], [null], [42]])('refuses %s as a topic or event name', async (bad) => {
		expect(await run(async (ctx) => { ctx.publish(bad, 'created', 1); })).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		expect(await run(async (ctx) => { ctx.publish('feed', bad, 1); })).toMatchObject({ ok: false, code: 'INVALID_EVENT' });
	});

	it('checks each changed name synchronously between repeated publishes', async () => {
		const badNames = ['bad"', 'x'.repeat(256) + '\ud800', new String('feed'), new String('valid'), null];
		const reply = await run(ctx => {
			const codes = [];
			for (const bad of badNames) {
				ctx.publish('feed', 'valid', 1);
				for (const [topic, event] of [[bad, 'valid'], ['feed', bad], [bad, bad]]) {
					try { ctx.publish(topic, event, 2); }
					catch (error) { codes.push(error.code); }
				}
				ctx.publish('feed', 'valid', 3);
			}
			return codes;
		});
		expect(reply).toMatchObject({
			ok: true,
			data: Array(badNames.length).fill(['INVALID_TOPIC', 'INVALID_EVENT', 'INVALID_TOPIC']).flat()
		});
		expect(feed()).toEqual([...Array(badNames.length * 2).fill('valid'), 'after']);
		expect(deferred()).toEqual([]);
	});

	it('still takes names outside ASCII, an empty name and a long one', async () => {
		const reply = await run(async (ctx) => {
			for (const topic of ['room:K\u00f6ln', 'room:\ud83d\ude00', '', 'x'.repeat(400)]) ctx.publish(topic, 'ge\u00e4ndert', 1);
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true, data: 'sent' });
		expect(deferred()).toEqual([]);
	});

	it('answers a live.room action with INVALID_TOPIC and keeps serving', async () => {
		const board = live.room({
			topic: (_ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [], guard: () => true,
			actions: { add: async (ctx, _id, text) => { ctx.publish('created', { id: 1, text }); return 'added'; } }
		});
		for (const [name, action] of Object.entries(board.__actions)) __register('refusal/board/' + name, action);
		const denied = await call('refusal/board/add', [BAD_NAMES.quote, 'hi']);
		expect(denied).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		expect(denied.error).not.toContain(BAD_NAMES.quote);
		expect(await call('refusal/board/add', ['42', 'hi'])).toMatchObject({ ok: true, data: 'added' });
	});
});

describe('data with no JSON form', () => {
	const VALUES = {
		'a BigInt': () => 1n,
		'a nested BigInt': () => ({ rows: [{ id: 1 }, { id: 2n }] }),
		'a circular reference': circular,
		'a function': () => () => 1,
		'a symbol': () => Symbol('s'),
		'a throwing toJSON': () => ({ toJSON() { throw new Error('boom'); } })
	};

	const SYNC_CALLS = {
		'ctx.publish with jitter': CALLS['ctx.publish with jitter'],
		'ctx.publishThrottled leading': CALLS['ctx.publishThrottled'],
		'ctx.batch(list)': CALLS['ctx.batch(list)'],
		'ctx.publishBatched': CALLS['ctx.publishBatched'],
		'publish()': CALLS['publish()']
	};

	it.each(Object.keys(SYNC_CALLS))('%s refuses unserializable data inside the call with VALIDATION', async (name) => {
		const reply = await run(async (ctx) => {
			const codes = [];
			for (const make of Object.values(VALUES)) {
				try { await SYNC_CALLS[name](ctx, 'feed', 'bad', make()); codes.push('sent'); } catch (err) { codes.push(err.code); }
			}
			return codes;
		});
		expect(reply.data).toEqual(Object.keys(VALUES).map(() => 'VALIDATION'));
		expect(feed()).not.toContain('bad');
		expect(deferred()).toEqual([]);
	});

	it.each(Object.keys(VALUES))('ctx.publish contains %s in the microtask flush and delivers sibling events without leaking raw values', async (kind) => {
		const reply = await run(async (ctx) => {
			ctx.publish('feed', 'one', 1);
			ctx.publish('feed', 'lost', VALUES[kind]());
			ctx.publish('other', 'two', 2);
			ctx.publish('feed', 'three', 3);
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true, data: 'sent' });
		expect(feed().filter((event) => event !== 'after')).toEqual(['one', 'three']);
		expect(deferred()).toEqual([{
			lane: 'microtask',
			failed: 1,
			topic: { kind: 'topic', valueType: 'string', ref: expect.any(String) },
			error: { kind: 'error', valueType: 'error', ref: expect.any(String) }
		}]);
		expect(JSON.stringify(records)).not.toContain('feed');
	});

	it('does not double-invoke object getters during ctx.publish', async () => {
		let reads = 0;
		await run(async (ctx) => {
			const payload = { get n() { reads++; return 7; } };
			ctx.publish('feed', 'getter', payload);
		});
		expect(reads).toBe(1);
		expect(frames.find((f) => f.event === 'getter')?.data).toEqual({ n: 7 });
	});

	it('contains bad data on throttle trailing edge and frees the throttle key for the next call', async () => {
		const reply = await run(async (ctx) => {
			ctx.publishThrottled('feed', 'tick', 1, 15);
			ctx.publishThrottled('feed', 'tick', { n: 1n }, 15);
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true, data: 'sent' });
		expect(deferred()).toMatchObject([{ lane: 'throttle', failed: 1 }]);

		// Prove the key was deleted BEFORE publishing, so the next call fires immediately.
		const nextReply = await run(async (ctx) => {
			ctx.publishThrottled('feed', 'tick', 2, 15);
			return 'sent';
		});
		expect(nextReply).toMatchObject({ ok: true, data: 'sent' });
		const ticks = frames.filter((f) => f.topic === 'feed' && f.event === 'tick').map((f) => f.data);
		expect(ticks).toEqual([1, 2]);
	});

	it('contains bad data on debounce timer without crashing', async () => {
		const reply = await run(async (ctx) => {
			ctx.publishDebounced('feed', 'late', { n: 1n }, 15);
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true, data: 'sent' });
		expect(deferred()).toMatchObject([{ lane: 'debounce', failed: 1 }]);
	});

	it.each([[true], [false]])('contains a flush error in ctx.batch(async callback) without holding back other entries (awaited: %s)', async (awaited) => {
		live.stream('badrow', async () => [], {
			transform: (row) => {
				if (row.fail) throw new Error('transform failed');
				return row;
			}
		});
		const reply = await run(async (ctx) => {
			const done = ctx.batch(async () => {
				ctx.publish('feed', 'one', 1);
				ctx.publish('badrow', 'lost', { fail: true });
				ctx.publish('feed', 'three', 3);
			});
			if (awaited) await done;
			return 'sent';
		});
		expect(reply).toMatchObject(awaited ? { ok: false, code: 'INTERNAL_ERROR' } : { ok: true, data: 'sent' });
		expect(feed().filter((event) => event !== 'after')).toEqual(['one', 'three']);
		expect(deferred()).toMatchObject([{ lane: 'batch', failed: 1 }]);
	});

	it('takes what JSON takes and judges projected data after transform', async () => {
		live.stream('rows', async () => [], { transform: (row) => ({ id: Number(row.id) }) });
		const reply = await run(async (ctx) => {
			const self = { id: 7n, toJSON() { return { id: String(this.id) }; } };
			for (const value of [undefined, null, self, new Date(0), { skipped: () => 1, also: Symbol('x') }, new Uint8Array(4), new Map([[1, 1n]])]) {
				ctx.publish('feed', 'ok', value);
			}
			ctx.publish('rows', 'created', { id: 1n });
			ctx.batch(() => { ctx.publish('rows', 'created', { id: 2n }); });
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true, data: 'sent' });
		expect(feed().filter((event) => event === 'ok')).toHaveLength(7);
		expect(deferred()).toEqual([]);
	});
});

describe('an option the adapter refuses and commit hooks', () => {
	it.each([[{ seq: 0 }], [{ seq: 'x' }], [{ epoch: -1 }], [{ onCommit: 1 }]])('%j fails inside the call', async (options) => {
		const reply = await run(async (ctx) => {
			ctx.publish('feed', 'before', 1);
			try { ctx.publish('feed', 'bad', 1, options); } catch (err) { return err.name; }
		});
		expect(reply).toMatchObject({ ok: true, data: 'TypeError' });
		expect(feed()).toContain('before');
		expect(feed()).not.toContain('bad');
	});

	it('contains a commit hook that throws and sends its event once', async () => {
		const reply = await run(async (ctx) => {
			ctx.publish('feed', 'committed', 1, { onCommit() { throw new Error('hook'); } });
			ctx.publish('feed', 'next', 1);
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true });
		expect(feed().filter((event) => event !== 'after')).toEqual(['committed', 'next']);
		expect(deferred()).toMatchObject([{ lane: 'onCommit', failed: 1 }]);
	});
});

describe('background publishers and watchers', () => {
	const watch = (path, source, reduce, options) => __registerAggregate(path, live.aggregate(source, { n: { init: () => 0, reduce } }, { topic: source + ':out', ...options }));

	it('contains a throwing aggregate watcher and sends every batch event once', async () => {
		watch('refusal/agg', 'feed', (_n, _event, data) => data.value.length);
		const reply = await run(async (ctx) => {
			ctx.publish('feed', 'one', null);
			ctx.publish('feed', 'two', { value: 'ab' });
			return 'sent';
		});
		expect(reply).toMatchObject({ ok: true, data: 'sent' });
		expect(feed().filter((event) => event !== 'after')).toEqual(['one', 'two']);
		expect(records.some((r) => r.event === 'reactive.watcher.failed')).toBe(true);
		expect(deferred()).toEqual([]);
	});

	it('contains a debounced aggregate output that cannot be sent', async () => {
		watch('refusal/agg', 'feed', () => 1n, { debounce: 10 });
		watch('refusal/windows', 'feed2', () => 1n, { debounce: 10, windows: { all: { type: 'lifetime' } } });
		expect(await run(async (ctx) => { ctx.publish('feed', 'one', 1); ctx.publish('feed2', 'one', 1); return 'sent'; })).toMatchObject({ ok: true });
		expect(records.filter((r) => r.event === 'reactive.watcher.failed').length).toBeGreaterThanOrEqual(2);
	});

	it('contains invalid publishes from a cron job and a live.effect', async () => {
		const effectErrors = [];
		onError((kind, err, source) => { effectErrors.push({ kind, path: source?.path, code: err?.code, message: err?.message }); });
		try {
			__registerCron('refusal/cron', live.cron('* * * * *', 'refusal:cron', (ctx) => {
				ctx.publish('room:4"2', 'created', 1);
			}));
			__registerEffect('refusal/eff', live.effect(['feed'], (_event, _data, platform) => {
				publish('room:4"2', 'created', 1);
				return platform;
			}));
			await _tickCron();
			const reply = await run(async (ctx) => {
				ctx.publish('feed', 'trigger', 1);
				return 'sent';
			});
			expect(reply).toMatchObject({ ok: true, data: 'sent' });
			expect(records.some((r) => r.event === 'cron.execution.failed')).toBe(true);
			await until(() => records.some((r) => r.event === 'reactive.effect.failed'), 'reactive.effect.failed event');
			expect(effectErrors.find((e) => e.path === 'refusal/eff')).toMatchObject({ kind: 'effect', code: 'INVALID_TOPIC' });
		} finally {
			onError(null);
		}
	});

	it('contains async onCommit rejections on microtask-queued publishes', async () => {
		const unhandled = [];
		const onUnhandled = (reason) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			const reply = await run(async (ctx) => {
				ctx.publish('feed', 'first', 1, {
					onCommit: async () => { throw new Error('async commit failed'); }
				});
				ctx.publish('feed', 'second', 2);
				return 'sent';
			});
			expect(reply).toMatchObject({ ok: true, data: 'sent' });
			await until(() => records.some((r) => r.event === 'publish.deferred.failed' && r.attributes?.lane === 'onCommit'), 'onCommit deferred failure');
			expect(feed().filter((event) => event !== 'after')).toEqual(['first', 'second']);
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('refuses invalid topic and event names before replay routing and coalescing', async () => {
		let replayWrites = 0;
		server.platform.replay = {
			publish: async () => { replayWrites++; return true; },
			read: async () => ({ events: [], gap: false })
		};
		__register('refusal/replayed', live.public(live.stream((_ctx, id) => 'room:' + id, async () => [], { replay: true })));
		__register('refusal/coalesced', live.public(live.stream('coal', async () => [], { coalesceBy: (d) => d.id })));
		await call('refusal/coalesced', [], { stream: true });

		const r1 = await run((ctx) => { ctx.publish('room:4"2', 'created', 1); });
		expect(r1).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		expect(replayWrites).toBe(0);

		const r2 = await run((ctx) => { ctx.publish('coal', 'ev"bad', { id: 1 }); });
		expect(r2).toMatchObject({ ok: false, code: 'INVALID_EVENT' });

		const r3 = await run((ctx) => { ctx.publish('room:ok', 'ev\nbad', 1); });
		expect(r3).toMatchObject({ ok: false, code: 'INVALID_EVENT' });
		expect(replayWrites).toBe(0);
	});

	it('validates buffered options before ctx.batch(callback) commits and does not misreport sync batch throws', async () => {
		const r1 = await run((ctx) => {
			ctx.batch(() => {
				ctx.publish('feed', 'first', 1);
				ctx.publish('feed', 'second', 2, { jitterMs: -1 });
			});
		});
		expect(r1).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(feed().filter((event) => event !== 'after')).toEqual([]);
		expect(records.filter((r) => r.event === 'publish.deferred.failed')).toEqual([]);

		// Sync batch whose publish fails on commit throws synchronously without emitting publish.deferred.failed.
		const r2 = await run((ctx) => {
			ctx.batch(() => {
				ctx.publish('feed', 'boom', 1n, { jitterMs: 5 });
			});
		});
		expect(r2).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(records.filter((r) => r.event === 'publish.deferred.failed')).toEqual([]);
	});

	it('contains throwing lazy loads during alarm recovery and cron ticks, inbound bus watchers, and throwing metric gauges', async () => {
		const unhandled = [];
		const onUnhandled = (reason) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		const prevMetrics = serverState.metricsInstruments;
		try {
			// Alarm & cron lazy-load rejection containment (throwing getter escapes per-loader try in lazy.js)
			configureAlarm({
				store: {
					nextGeneration: async () => 1,
					get: async () => null,
					set: async () => {},
					delete: async () => {},
					due: async () => [],
					claim: async () => null,
					complete: async () => {},
					fail: async () => {},
					getExecution: async () => null,
					executions: async () => [],
					requeue: async () => false
				}
			});
			_queueLazy({ type: 'cron', path: 'broken/alarm-mod', get loader() { throw new Error('broken alarm lazy'); } });
			await _pollAlarms();
			expect(records.some((r) => r.event === 'alarm.lazy.failed')).toBe(true);
			_resetLazy();
			_queueLazy({ type: 'cron', path: 'broken/cron-mod', get loader() { throw new Error('broken cron lazy'); } });
			await _tickCron();
			expect(records.some((r) => r.event === 'cron.execution.failed' && r.attributes?.path === '*')).toBe(true);
			_resetLazy();

			// Inbound cluster bus deliverReceived contains throwing aggregate reducer
			watch('refusal/busAgg', 'busfeed', (n, _event, d) => n + d.value.length);
			expect(typeof server.platform.deliverReceived).toBe('function');
			expect(() => server.platform.deliverReceived('busfeed', 'created', { value: 'ab' })).not.toThrow();
			expect(records.some((r) => r.event === 'reactive.watcher.failed')).toBe(false);
			expect(() => server.platform.deliverReceived('busfeed', 'created', { value: null })).not.toThrow();
			expect(records.some((r) => r.event === 'reactive.watcher.failed')).toBe(true);

			// Throwing background metrics gauge flush is contained on microtask
			serverState.metricsInstruments = {
				backgroundInflight: { set: () => { throw new Error('broken gauge'); } },
				backgroundQueued: { set: () => { throw new Error('broken gauge'); } }
			};
			_bgInflight('effect', 1);
			_bgInflight('effect', -1);
			await sleep(20);
			expect(unhandled).toEqual([]);
		} finally {
			_resetLazy();
			serverState.metricsInstruments = prevMetrics;
			_resetAlarms();
			configureAlarm(null);
			process.off('unhandledRejection', onUnhandled);
		}
	});
});

describe('test platforms enforce the adapter name rule', () => {
	it('mockPlatform, mockContractPlatform, and createTestEnv refuse invalid publish names', () => {
		const mock = mockPlatform();
		expect(() => mock.publish('room:4"2', 'created', 1)).toThrow();
		expect(() => mock.publish('feed', 'ev\\bad', 1)).toThrow();
		expect(() => mock.publish(42, 'created', 1)).toThrow(TypeError);

		const contract = mockContractPlatform();
		expect(() => contract.publishBatched([
			{ topic: 'feed', event: 'ok', data: 1 },
			{ topic: 'room:4"2', event: 'bad', data: 2 }
		])).toThrow();
		expect(contract.published).toHaveLength(0);

		const env = createTestEnv();
		try {
			expect(() => env.platform.publish('room:4"2', 'created', 1)).toThrow();
			expect(() => env.platform.publish('feed', 'ev\n1', 1)).toThrow();
			expect(() => env.platform.publish('feed', 'ok\ud800', 1)).toThrow();
		} finally {
			env.cleanup();
		}
	});
});

describe('two-worker cluster mode', () => {
	it('refuses invalid names inside the call and contains deferred timer failures with totalWorkers=2', async () => {
		const worker = new Worker(new URL('./helpers/publish-refusal-cluster-worker.mjs', import.meta.url), {
			workerData: { totalWorkers: 2 }
		});
		const exited = once(worker, 'exit', { signal: AbortSignal.timeout(15000) });
		try {
			const [res] = await once(worker, 'message', { signal: AbortSignal.timeout(15000) });
			const [code] = await exited;
			expect(code).toBe(0);
			expect(res.badTopic).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
			expect(res.badTopic.error).not.toContain('4"2');
			expect(res.badEvent).toMatchObject({ ok: true, data: 'INVALID_EVENT' });
			expect(res.badData).toMatchObject({ ok: true, data: 'sent' });
			expect(res.feedEvents.map((e) => e.event)).toContain('good');
			expect(res.deferredLanes).toContain('microtask');
			expect(res.debounceBadTopic).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
			expect(res.debounceBadData).toMatchObject({ ok: true, data: 'sent' });
			expect(res.throttleTrailing).toMatchObject({ ok: true, data: 'sent' });
			expect(res.throttleAfter).toMatchObject({ ok: true, data: 'sent' });
			expect(res.batchBadTopic).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
			expect(res.roomBad).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
			expect(res.roomGood).toMatchObject({ ok: true, data: 'added' });
			expect(res.feedEvents.map((e) => e.event)).not.toContain('never');
			expect(res.feedEvents.filter((e) => e.event === 'tick').map((e) => e.data)).toEqual([1, 2]);
			expect(res.deferredLanes).toContain('debounce');
			expect(res.deferredLanes).toContain('throttle');
		} finally {
			await worker.terminate();
		}
	}, 20000);
});
