// A publish to a replay stream's topic writes the replay buffer whether or not
// the publishing process has a local subscriber of that topic: tenant-scoped
// wire topics resolve to their logical topic, and a stream with a topic
// factory registers its topic pattern at declaration. Asserts on the calls to
// `platform.replay.publish`, since a live frame carries a seq either way.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, realtime, handleRpc, close, __register, publish, _beginHmrReload, _prepareHmr, _restoreHmr, _rehydrateHmrStreams, _resetInvalidationWatch, _resetRedactRegistry } from '../src/server.js';
import { state } from '../src/server/state.js';
import { WRAPPED_FOR_REPLAY, _confirmedReplayPublish, _registeredReplayTopicCount, _reserveReplayTopic, _resetReplayRouting } from '../src/server/replay-routing.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { monotonicNow, setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { INFERENCE_CALLS } from '../src/server/topic-inference.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';

let n = 0;
let saved;

function replayPlatform() {
	const platform = mockPlatform();
	const buffered = [];
	platform.replay = {
		publish(target, topic, event, data) {
			const seq = buffered.push(topic);
			return { outcome: 'committed', phase: 'complete', seq, persisted: true, broadcasted: target.publish(topic, event, data) };
		 },
		seq: async () => 0,
		since: async () => null
	};
	return { platform, buffered };
}

beforeEach(() => { saved = state.cronPlatform; });
afterEach(() => { state.cronPlatform = saved; _resetReplayRouting(); _resetRedactRegistry(); _resetTenantResolver(); });

describe('replay buffer routing for a publisher without a local subscriber', () => {
	it.each([
		['committed', true, false],
		['storage-rejected', false, false],
		['degraded', false, true],
		['retention-failed', true, false],
		['fanout-failed', true, null],
		['indeterminate', null, false]
	])(
		'uses the replay publisher once and observes its %s outcome', async (outcome, persisted, broadcasted) => {
			const topic = 'rscope-outcome-' + ++n;
			__register(topic, live.stream(topic, async () => [], { replay: true }));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			const records = [];
			const restore = setOperationalEventSink(record => records.push(record));
			try {
				let complete;
				platform.replay.publish = vi.fn(() => new Promise(resolve => { complete = resolve; }));
				expect(publish(topic, 'created', { private: 'record data' })).toBe(true);
				expect(records).toHaveLength(0);
				complete({ outcome, persisted, broadcasted, error: new Error('private storage detail') });
				await Promise.resolve();
				expect(platform.replay.publish).toHaveBeenCalledTimes(1);
				expect(buffered).toEqual([]);
				// Only a write that surely failed goes out live, without a number.
				expect(platform.published).toEqual(outcome === 'storage-rejected'
					? [expect.objectContaining({ topic, event: 'created', data: { private: 'record data' }, options: { seq: false } })] : []);
				if (outcome === 'committed') expect(records).toEqual([]);
				else {
					expect(records).toHaveLength(1);
					expect(records[0]).toMatchObject({ event: 'replay.publish.incomplete', attributes: { outcome } });
					expect(JSON.stringify(records)).not.toContain('private');
					expect(JSON.stringify(records)).not.toContain(topic);
				}
			} finally { restore(); }
		}
	);

	describe('the pages of a topic whose event the buffer did not send', () => {
		const rejected = { outcome: 'storage-rejected', persisted: false, broadcasted: false };
		const GAP = '__realtime.gap';
		let platform, restore, records;
		function stream() {
			const topic = 'rscope-unsent-' + ++n;
			__register(topic, live.stream(topic, async () => [], { replay: true }));
			return topic;
		}
		const sent = () => platform.published.map(({ topic, event, data, options }) => event === GAP ? [topic, 'load again', options] : [topic, data, options]);
		beforeEach(() => {
			vi.useFakeTimers();
			setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
			({ platform } = replayPlatform());
			state.cronPlatform = platform;
			records = [];
			restore = setOperationalEventSink(record => records.push(record));
		});
		afterEach(() => { restore(); resetRuntimeEnv(); vi.useRealTimers(); });

		it('get a burst of refused events live and load again once afterwards', async () => {
			const topics = [stream(), stream()];
			platform.replay.publish = vi.fn(async () => rejected);
			for (let i = 0; i < 6; i++) {
				expect(publish(topics[i % 2], 'created', i)).toBe(true);
				await vi.advanceTimersByTimeAsync(500);
			}
			expect(sent()).toEqual([0, 1, 2, 3, 4, 5].map(i => [topics[i % 2], i, { seq: false }]));
			await vi.advanceTimersByTimeAsync(3000);
			const again = { seq: false, jitterMs: 5000 };
			expect(sent().slice(6)).toEqual([[topics[0], 'load again', again], [topics[1], 'load again', again]]);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(platform.published).toHaveLength(8);
			expect(records).toHaveLength(6);
		});

		it('load again only once the buffer answers, which is asked one question at a time', async () => {
			let away = true;
			platform.replay.publish = vi.fn(async () => rejected);
			platform.replay.seq = vi.fn(async () => { if (away) throw new Error('store away'); return 0; });
			const topics = [stream(), stream(), stream()], gaps = () => platform.published.filter(({ event }) => event === GAP).map(({ topic }) => topic);
			for (const topic of topics) publish(topic, 'created', 1);
			await vi.advanceTimersByTimeAsync(120_000);
			expect(gaps()).toEqual([]);
			// After 2, 6 and 14 seconds, then every 10.
			expect(platform.replay.seq).toHaveBeenCalledTimes(13);
			expect(new Set(platform.replay.seq.mock.calls.map(([topic]) => topic))).toEqual(new Set(topics));
			away = false;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(gaps().sort()).toEqual([...topics].sort());
			await vi.advanceTimersByTimeAsync(60_000);
			expect(gaps()).toHaveLength(3);
			expect(platform.replay.seq).toHaveBeenCalledTimes(14);
		});

		it('are not told by a server that was reset while it waited', async () => {
			let answer;
			platform.replay.publish = vi.fn(async () => rejected);
			platform.replay.seq = vi.fn(() => new Promise(resolve => { answer = resolve; }));
			publish(stream(), 'created', 1);
			await vi.advanceTimersByTimeAsync(2000);
			_resetReplayRouting();
			answer(0);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(platform.published.filter(({ event }) => event === GAP)).toEqual([]);
		});

		it('load again at most every half minute, also with a pause between two refused publishes', async () => {
			const topic = stream();
			platform.replay.publish = vi.fn(async () => rejected);
			for (let i = 0; i < 40; i++) { publish(topic, 'created', i); await vi.advanceTimersByTimeAsync(3000); }
			expect(platform.published.filter(({ event }) => event === GAP).length).toBeLessThanOrEqual(5);
		});

		it.each([['is refused', () => Promise.reject(new Error('away'))], ['is never answered', () => new Promise(() => {})]])('load again although the question about another topic %s', async (_, answer) => {
			const [bad, good] = [stream(), stream()];
			platform.replay.publish = vi.fn(async () => rejected);
			platform.replay.seq = vi.fn(topic => topic === bad ? answer() : Promise.resolve(0));
			publish(bad, 'created', 1);
			publish(good, 'created', 1);
			// Requests have a platform of their own each.
			for (let i = 0; i < 80; i++) {
				state.cronPlatform = Object.create(platform);
				publish(bad, 'created', i);
				await vi.advanceTimersByTimeAsync(1000);
			}
			expect(platform.published.filter(({ event }) => event === GAP).map(({ topic }) => topic)).toContain(good);
		});

		it('load again every half minute while the store refuses to write but answers', async () => {
			const topic = stream();
			platform.replay.publish = vi.fn(async () => rejected);
			for (let i = 0; i < 65; i++) {
				publish(topic, 'created', i);
				await vi.advanceTimersByTimeAsync(1000);
			}
			await vi.advanceTimersByTimeAsync(5000);
			expect(platform.published.filter(({ event }) => event === GAP)).toHaveLength(2);
		});

		it.each([
			['a lost reply', async () => ({ outcome: 'indeterminate', persisted: null, broadcasted: null })],
			['a partial delivery', async () => ({ outcome: 'fanout-failed', persisted: true, broadcasted: null, seq: 1 })],
			['a buffer that rejects', async () => { throw new Error('store away'); }]
		])('load again after %s, without a second delivery', async (_, answer) => {
			const topic = stream();
			platform.replay.publish = vi.fn(answer);
			publish(topic, 'created', 1);
			await vi.advanceTimersByTimeAsync(3000);
			expect(sent()).toEqual([[topic, 'load again', { seq: false, jitterMs: 5000 }]]);
		});

		it.each([
			['a stored event', { outcome: 'committed', persisted: true, broadcasted: false, seq: 1 }],
			['a fallback of the buffer', { outcome: 'degraded', persisted: false, broadcasted: false }],
			['a failed trim', { outcome: 'retention-failed', persisted: true, broadcasted: false, seq: 1 }],
			['the boolean of an older buffer', false]
		])('are left alone after %s', async (_, receipt) => {
			platform.replay.publish = vi.fn(async () => receipt);
			publish(stream(), 'created', 1);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(platform.published).toEqual([]);
		});
	});

	it('uses a separate receipt method once when replay.publish only reports delivery', async () => {
		const topic = 'rscope-outcome-' + ++n;
		__register(topic, live.stream(topic, async () => [], { replay: true }));
		const { platform } = replayPlatform();
		state.cronPlatform = platform;
		platform.replay.publishOutcome = vi.fn(platform.replay.publish);
		platform.replay.publish = vi.fn(() => false);
		const receipt = await _confirmedReplayPublish(platform, topic, 'set', 'snapshot');
		expect(receipt).toMatchObject({ outcome: 'committed', persisted: true });
		expect(platform.replay.publishOutcome).toHaveBeenCalledExactlyOnceWith(platform, topic, 'set', 'snapshot');
		expect(platform.replay.publish).not.toHaveBeenCalled();
		expect(platform.published).toHaveLength(1);
	});

	it('observes a rejected transport from the in-memory buffer without retrying its fan-out', () => {
		const topic = 'rscope-transport-' + ++n;
		__register(topic, live.stream(topic, async () => [], { replay: true }));
		const platform = mockPlatform();
		state.cronPlatform = platform;
		platform.replay = createReplay();
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record));
		try {
			const delivered = platform.publish;
			platform.publish = (...args) => {
				delivered(...args);
				throw new Error('private delivery detail');
			};
			// An unconfirmed transport can be a thrown error or a returned
			// receipt. Both must be reported without a second broadcast.
			try { publish(topic, 'created', { private: 'data' }); }
			catch (error) { expect(error.message).toBe('Replay publication was not confirmed'); }
			expect(platform.published).toHaveLength(1);
			expect(records).toHaveLength(1);
			expect(records[0]).toMatchObject({ event: 'replay.publish.incomplete', attributes: { outcome: 'indeterminate' } });
			expect(JSON.stringify(records)).not.toContain('private');
		} finally { restore(); }
	});

	it('returns the original settled storage receipt to a confirmation caller', async () => {
		const topic = 'rscope-confirmed-' + ++n;
		__register(topic, live.stream(topic, async () => [], { replay: true }));
		const { platform } = replayPlatform();
		const result = { outcome: 'committed', phase: 'complete', seq: 4, persisted: true, broadcasted: false };
		platform.replay.publish = vi.fn(async () => result);
		await expect(_confirmedReplayPublish(platform, topic, 'set', 'value')).resolves.toBe(result);
		expect(platform.replay.publish).toHaveBeenCalledExactlyOnceWith(platform, topic, 'set', 'value');
		expect(platform.published).toHaveLength(0);
	});

	it.each(['REPLAY_SEQ_MODE', 'REPLAY_SEQ_NOT_INCREASING'])('reports %s once per refusal streak and preserves the generation', async code => {
		const topic = 'rscope-async-' + ++n;
		__register(topic, live.stream(topic, async () => [], { replay: true, delta: { fromSeq: () => [] } }));
		const { platform } = replayPlatform();
		state.cronPlatform = platform;
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record));
		try {
			platform.replay.currentEpoch = async () => 37;
			platform.replay.publish = async (_platform, _topic, _event, _data, { seq }) => {
				if (seq === 3) return { outcome: 'committed', persisted: true, broadcasted: false };
				throw Object.assign(new RangeError('private detail'), { code });
			};
			for (const seq of [1, 2, 3, 4]) publish(topic, 'created', { id: seq }, { seq });
			await vi.waitFor(() => expect(platform.published).toHaveLength(3));
			expect(platform.published.map(entry => entry.options)).toEqual([1, 2, 4].map(seq => ({ seq, epoch: 37 })));
			// Stored numbers in between do not end the streak, a quiet minute does.
			expect(records.map(record => record.attributes.reason)).toEqual([code]);
			const at = monotonicNow();
			setRuntimeEnv({ clock: { monotonic: () => at + 61_000 } });
			publish(topic, 'created', { id: 5 }, { seq: 5 });
			await vi.waitFor(() => expect(records).toHaveLength(2));
			expect(records[1].attributes.reason).toBe(code);
			expect(JSON.stringify(records)).not.toContain('private detail');
		} finally { restore(); resetRuntimeEnv(); }
	});

	it('delivers a lower numbered event once with the store epoch', () => {
		const topic = 'rscope-sequence-' + ++n;
		__register(topic, live.stream(topic, async () => [], { replay: true }));
		const platform = mockPlatform();
		state.cronPlatform = platform;
		platform.replay = createReplay();
		publish(topic, 'created', { id: 1 }, { seq: 40 });
		publish(topic, 'created', { id: 2 }, { seq: 39 });
		expect(platform.published).toHaveLength(2);
		expect(platform.published[1].options).toMatchObject({ seq: 39, epoch: platform.replay.currentEpoch(topic) });
		expect(platform.published[0].options.seq).toBe(40);
	});

	it('routes a static topic, unscoped and tenant-scoped', () => {
		const topic = 'rscope-static-' + ++n;
		__register('rscope/static' + n, live.stream(topic, async () => [], { merge: 'crud', key: 'id', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish(topic, 'created', { id: 1 });
		live.tenant('acme').publish(topic, 'created', { id: 2 });
		publish('@t/other/' + topic, 'created', { id: 3 });
		expect(buffered).toEqual([topic, '@t/acme/' + topic, '@t/other/' + topic]);
		expect(platform.published.map((p) => p.topic)).toEqual(buffered);
	});

	it('refuses a static literal topic starting with the reserved tenant prefix @t/', () => {
		expect(() => live.stream('@t/nested/leaf', async () => [], { replay: true })).toThrow(/reserved tenant prefix '@t\/'/);
		expect(() => live.channel('@t/nested/leaf')).toThrow(/reserved tenant prefix '@t\/'/);
		expect(() => live.flag('@t/nested/leaf', false)).toThrow(/^\[svelte-realtime\] live\.flag topic '@t\/nested\/leaf' uses reserved tenant prefix '@t\/'/);
		expect(() => live.flag('__nested', false)).toThrow(/^\[svelte-realtime\] live\.flag topic '__nested' uses reserved prefix '__'/);
	});

	it('does not retain dynamic wire entries for pattern-covered factory streams across rooms and tenants', async () => {
		const prefix = 'rscope-pat-' + ++n + ':';
		const route = 'rscope/pat' + n;
		__register(route, live.stream((ctx, roomId) => prefix + roomId, async () => [], { merge: 'crud', key: 'id', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		realtime({ tenant: (user) => user.org });
		const before = _registeredReplayTopicCount();
		for (const org of ['acme', 'beta']) {
			for (let i = 0; i < 16; i++) {
				const ws = mockWs({ id: 'u-' + i, org });
				handleRpc(ws, toArrayBuffer({ rpc: route, id: `${org}-${i}`, args: ['room' + i], stream: true, attach: true }), platform);
				await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
				close(ws, { platform });
				platform.sent.length = 0;
			}
		}
		expect(_registeredReplayTopicCount()).toBe(before);
		live.tenant('gamma').publish(prefix + 'room99', 'created', { id: 99 });
		expect(buffered).toEqual(['@t/gamma/' + prefix + 'room99']);
	});

	it('end-to-end: handler ctx.publish and ctx.tenant(id).publish write monotonic sequences and resume replays missed tenant events', async () => {
		const topic = 'rscope-e2e-' + ++n;
		const streamRoute = 'rscope/e2e-stream' + n;
		const rpcRoute = 'rscope/e2e-write' + n;
		__register(streamRoute, live.stream(topic, async () => [{ id: 0 }], { merge: 'crud', key: 'id', replay: true }));
		__register(rpcRoute, live(async (ctx, targetTenant, item) => {
			if (targetTenant) ctx.tenant(targetTenant).publish(topic, 'created', item);
			else ctx.publish(topic, 'created', item);
			return 'ok';
		}));

		const platform = mockPlatform();
		platform.replay = createReplay();
		state.cronPlatform = platform;
		realtime({ tenant: (user) => user.org });

		// Publish to tenant 'acme' BEFORE any local 'acme' subscriber exists, via handler ctx.tenant('acme').publish and ctx.publish.
		const adminWs = mockWs({ id: 'admin', org: 'ops' });
		handleRpc(adminWs, toArrayBuffer({ rpc: rpcRoute, id: 'w1', args: ['acme', { id: 1 }] }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 'w1')?.data.ok).toBe(true));

		const acmeWriter = mockWs({ id: 'writer', org: 'acme' });
		handleRpc(acmeWriter, toArrayBuffer({ rpc: rpcRoute, id: 'w2', args: [null, { id: 2 }] }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 'w2')?.data.ok).toBe(true));

		// Also publish into tenant 'beta' to verify tenant buffers stay isolated.
		handleRpc(adminWs, toArrayBuffer({ rpc: rpcRoute, id: 'w3', args: ['beta', { id: 99 }] }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 'w3')?.data.ok).toBe(true));

		// A resuming 'acme' client starting from seq 1 gets ONLY 'acme' seq 2 from the replay buffer.
		const acmeReader = mockWs({ id: 'reader', org: 'acme' });
		const epoch = platform.replay.currentEpoch('@t/acme/' + topic);
		handleRpc(acmeReader, toArrayBuffer({ rpc: streamRoute, id: 'res1', args: [], stream: true, seq: 1, epoch }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 'res1' && f.data?.attach !== true)).toBeDefined());
		const resumeReply = platform.sent.find((f) => f.event === 'res1' && f.data?.attach !== true).data;
		expect(resumeReply).toMatchObject({
			ok: true,
			replay: true,
			seq: 2,
			data: [{ seq: 2, event: 'created', data: { id: 2 } }]
		});
		close(acmeReader, { platform });
		close(acmeWriter, { platform });
		close(adminWs, { platform });
	});

	it('uses one static replay registration across successive tenant publishers', () => {
		const topic = 'rscope-churn-' + ++n;
		__register('rscope/churn' + n, live.stream(topic, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		const registered = _registeredReplayTopicCount();
		const expected = [];
		for (let i = 0; i < 128; i++) {
			const tenant = 'tenant-' + i;
			live.tenant(tenant).publish(topic, 'set', i);
			expected.push('@t/' + tenant + '/' + topic);
		}
		live.tenant('tenant-0').publish(topic, 'set', 128);
		expected.push('@t/tenant-0/' + topic);
		expect(buffered).toEqual(expected);
		expect(_registeredReplayTopicCount()).toBe(registered);
	});

	it('keeps the static registration count when tenant subscriptions open and close', async () => {
		const topic = 'rscope-sub-' + ++n;
		const route = 'rscope/sub' + n;
		__register(route, live.stream(topic, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		realtime({ tenant: user => user.org });
		const registered = _registeredReplayTopicCount();
		for (const org of ['first', 'second']) {
			const ws = mockWs({ id: 'user', org });
			handleRpc(ws, toArrayBuffer({ rpc: route, id: org, args: [], stream: true, attach: true }), platform);
			await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
			expect(ws.isSubscribed('@t/' + org + '/' + topic)).toBe(true);
			close(ws, { platform });
			live.tenant(org).publish(topic, 'set', org);
			expect(_registeredReplayTopicCount()).toBe(registered);
			platform.sent.length = 0;
		}
		expect(buffered).toEqual(['@t/first/' + topic, '@t/second/' + topic]);
	});

	it('keeps a subscribed context-dependent factory topic eligible for its own tenant', async () => {
		const prefix = 'rscope-dynamic-' + ++n + ':';
		const route = 'rscope/dynamic' + n;
		__register(route, live.stream(ctx => ctx.user.box, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		realtime({ tenant: user => user.org });
		const ws = mockWs({ id: 'alice', org: 'first', box: prefix + 'alice' });
		handleRpc(ws, toArrayBuffer({ rpc: route, id: 'sub', args: [], stream: true, attach: true }), platform);
		await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
		live.tenant('first').publish(prefix + 'alice', 'set', 1);
		live.tenant('second').publish(prefix + 'alice', 'set', 2);
		close(ws, { platform });
		expect(buffered).toEqual(['@t/first/' + prefix + 'alice']);
	});

	it('isolates unscoped context-dependent dynamic topics from tenants', async () => {
		const prefix = 'rscope-unscoped-dyn-' + ++n + ':';
		const route = 'rscope/unscoped-dyn' + n;
		__register(route, live.stream(ctx => ctx.user.box, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		realtime({ tenant: user => user.org ?? null });
		const ws = mockWs({ id: 'alice', org: null, box: prefix + 'alice' });
		handleRpc(ws, toArrayBuffer({ rpc: route, id: 'sub-null', args: [], stream: true, attach: true }), platform);
		await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
		publish(prefix + 'alice', 'set', 1);
		live.tenant('acme').publish(prefix + 'alice', 'set', 2);
		close(ws, { platform });
		expect(buffered).toEqual([prefix + 'alice']);
	});

	it('routes a topic factory, unscoped and tenant-scoped', () => {
		const prefix = 'rscope-room-' + ++n + ':';
		__register('rscope/room' + n, live.stream((ctx, roomId) => prefix + roomId, async () => [], { merge: 'crud', key: 'id', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish(prefix + '7', 'created', { id: 1 });
		live.tenant('acme').publish(prefix + '8', 'created', { id: 2 });
		expect(buffered).toEqual([prefix + '7', '@t/acme/' + prefix + '8']);
	});

	it('routes a topic factory with a literal suffix and two arguments', () => {
		const id = ++n;
		__register('rscope/doc' + id, live.stream((ctx, org, doc) => 'rscope-org-' + id + '/' + org + '/doc/' + doc, async () => [], { merge: 'crud', key: 'id', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('rscope-org-' + id + '/o1/doc/d1', 'created', { id: 1 });
		publish('rscope-org-' + id + '/o1/file/d1', 'created', { id: 2 });
		expect(buffered).toEqual(['rscope-org-' + id + '/o1/doc/d1']);
	});

	it('leaves topics outside the pattern and topics another stream declared to the plain publish', () => {
		const prefix = 'rscope-chat-' + ++n + ':';
		__register('rscope/chat' + n, live.stream((ctx, roomId) => prefix + roomId, async () => [], { merge: 'crud', key: 'id', replay: true }));
		__register('rscope/lobby' + n, live.stream(prefix + 'lobby', async () => [], { merge: 'crud', key: 'id' }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish(prefix + 'lobby', 'created', { id: 1 });
		live.tenant('acme').publish(prefix + 'lobby', 'created', { id: 1 });
		publish(prefix + '7:typing', 'created', { id: 2 });
		publish('rscope-other-' + n, 'created', { id: 3 });
		expect(buffered).toEqual([]);
		expect(platform.published).toHaveLength(4);
	});

	it('leaves a topic another factory stream also produces to the plain publish', () => {
		const id = ++n;
		__register('rscope/room' + id, live.stream((ctx, roomId) => 'rscope-room-' + id + '-' + roomId, async () => [], { merge: 'crud', key: 'id', replay: true }));
		__register('rscope/typing' + id, live.stream((ctx, roomId) => 'rscope-room-' + id + '-' + roomId + '-typing', async () => [], { merge: 'latest' }));
		__register('rscope/same' + id, live.stream((ctx, roomId) => 'rscope-room-' + id + '-' + roomId, async () => [], { merge: 'set' }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('rscope-room-' + id + '-5-typing', 'set', { typing: true });
		publish('rscope-room-' + id + '-5', 'created', { id: 1 });
		expect(buffered).toEqual(['rscope-room-' + id + '-5']);
	});

	it('routes a factory that reads ctx by the literal text in front', () => {
		const prefix = 'rscope-user:';
		__register('rscope/user' + ++n, live.stream((ctx) => 'rscope-user:' + ctx.user.id, async () => [], { merge: 'crud', key: 'id', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish(prefix + 'u1', 'created', { id: 1 });
		publish('u1', 'created', { id: 1 });
		expect(buffered).toEqual([prefix + 'u1']);
	});

	const fail = () => { throw new TypeError('Invalid argument'); };
	const integer = value => Number.isInteger(value) ? value : fail();
	const slug = value => typeof value === 'string' && /^[a-z][a-z0-9-]*$/.test(value) ? value : fail();
	const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value) ? value : fail();
	const id = '12345678-1234-4123-8123-123456789abc';

	it.each([
		['a string check', (_, v) => 'ns:' + (typeof v === 'string' ? v : fail()), ['ns:a', 'ns:7'], ['ns', 'other:a', 'ns:a:b']],
		['a trimmed argument', (_, v) => 'ns:' + v.trim(), ['ns:a'], ['ns:a:b']],
		['a lower-cased argument', (_, v) => 'ns:' + v.toLowerCase(), ['ns:a'], [], ['ns:A']],
		['an integer', (_, v) => 'ns:' + integer(v), ['ns:7', 'ns:8'], ['n:7'], ['ns:a', 'ns:7.5']],
		['a padded integer', (_, v) => 'ns:' + String(integer(v)).padStart(4, '0'), ['ns:0007'], [], ['ns:7']],
		['an encoded argument', (_, v) => 'ns/' + encodeURIComponent(typeof v === 'string' ? v : fail()), ['ns/a%20b', 'ns/a'], []],
		['a token with a converted argument', (_, v) => live.topic`ns:${Number(v)}:end`, ['ns:7:end'], ['ns:a:end', 'ns:7']],
		['a literal that repeats the argument', (_, v) => 'ns:' + slug(v) + ':ns', ['ns:ns:ns', 'ns:a:ns'], ['ns:a:a']],
		['an argument used twice', (_, v) => 'ns:' + slug(v) + ':' + v, ['ns:a:a', 'ns:ns:ns'], [], ['ns:a:b']],
		['reversed arguments', (_, a, b) => 'ns:' + integer(b) + ':' + slug(a), ['ns:7:a', 'ns:8:b'], [], ['ns:a:7', 'ns:a:a']],
		['equal and sorted arguments', (_, a, b) => 'ns:' + [slug(a), slug(b)].sort().join(':'), ['ns:a:a', 'ns:a:b'], [], ['ns:b:a']],
		['a checked prefix', (_, v) => (slug(v).startsWith('x') ? 'ext:' : 'int:') + v, ['ext:x1', 'int:a', 'ext:x2'], ['ext:a', 'int:x1']],
		['a discriminated prefix', (_, kind, v) => (kind === 'vip' ? 'vip:' : 'std:') + slug(v), ['vip:a', 'std:b'], ['other:a', 'vip:7']],
		['an optional prefix branch', (_, v, tag) => (tag === 'vip' ? 'vip:' : '') + 'ns:' + slug(v), ['ns:a', 'vip:ns:b'], ['other:ns:a']],
		['an optional trailing argument without default', (_, v, tab) => tab ? 'ns:' + slug(v) + ':' + slug(tab) : 'ns:' + slug(v), ['ns:a', 'ns:a:open'], [], ['ns:7']],
		['an unchecked optional trailing argument', (_, v, tab) => tab ? 'ns:' + v + ':' + tab : 'ns:' + v, ['ns:a', 'ns:a:open'], ['ns', 'other:a']],
		['a prefix and a shape by argument type', (_, v) => typeof v === 'number' ? 'num:' + v + ':n' : 'str:' + slug(v), ['num:7:n', 'str:a'], [], ['num:a:n', 'str:7']],
		['a type branch a template hides', (_, v) => typeof v === 'string' ? 'str:' + v : 'num:' + v, ['str:a', 'num:7'], [], ['num:a']],
		['a default argument', (_, v, tab = 'all') => 'ns:' + slug(v) + ':' + tab, ['ns:a:all', 'ns:a:open'], ['ns:a']],
		['rest arguments', (_, ...parts) => 'ns:' + parts.map(slug).join(':'), ['ns:a', 'ns:a:b'], [], ['ns:7']],
		['other separators', (_, a, b) => 'room-' + integer(a) + '.' + uuid(b), ['room-7.' + id], ['room'], ['room-a.' + id, 'room-7.' + id + '.x']],
		['letters in front of a number', (_, v) => 'user' + integer(v), ['user42'], ['use42'], ['user', 'user42a']]
	])('stores the topics of a factory with %s', (_label, factory, made, plain, alike = []) => {
		__register('rscope/infer', live.stream(factory, () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		// A name with the texts and the parts of the others is stored too.
		const stored = [...made, ...alike];
		// The first name a process sees decides nothing for the next ones.
		const names = [...plain, ...stored, ...stored.toReversed(), ...plain];
		for (const name of names) { publish(name, 'set', 1); live.tenant('acme').publish(name, 'set', 1); }
		expect(buffered).toEqual([...stored, ...stored.toReversed()].flatMap(name => [name, '@t/acme/' + name]));
	});

	it('sends jittered publishes past a known replay buffer without a counter sequence', () => {
		const topic = 'rscope-jitter-' + ++n;
		__register('rscope/jitter' + n, live.stream(topic, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish(topic, 'set', 1, { jitterMs: 50 });
		const helpers = _getCtxHelpers(platform);
		helpers.publish(topic, 'set', 2, { jitterMs: 50 });
		expect(buffered).toEqual([]);
		expect(platform.published.map(entry => entry.options)).toEqual([
			{ jitterMs: 50, seq: false },
			{ jitterMs: 50, seq: false }
		]);
	});

	it('calls no function for a name without its texts, or with its texts and its parts', () => {
		const check = vi.fn(uuid);
		__register('rscope/uncalled', live.stream((_ctx, a, b) => 'ns:' + check(a) + ':' + check(b), () => [], { replay: true }));
		__register('rscope/uncalled-user', live.stream(ctx => 'user:' + check(ctx.user.id), () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		const names = ['ns:' + id + ':' + id, 'user:' + id];
		for (const name of ['foreign:1:2', ...names]) publish(name, 'set', 1);
		expect(buffered).toEqual(names);
		expect(check).not.toHaveBeenCalled();
	});

	it('asks a helper once about a name', () => {
		const check = vi.fn(uuid), make = (a, b) => ['ns', check(a), check(b)].join(':');
		__register('rscope/bounded', live.stream((_ctx, a, b) => make(a, b), () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('warm:up', 'set', 1);
		check.mockClear();
		publish('ns:1:2:3:4:5:6:7:8:9:10-11-12-13-14', 'set', 1);
		const calls = check.mock.calls.length;
		expect(calls).toBeGreaterThan(0);
		expect(calls).toBeLessThanOrEqual(3 * INFERENCE_CALLS);
		for (let i = 0; i < 3; i++) publish('ns:1:2:3:4:5:6:7:8:9:10-11-12-13-14', 'set', 1);
		expect(check).toHaveBeenCalledTimes(calls);
		publish('ns:' + id + ':' + id, 'set', 1);
		expect(buffered).toEqual(['ns:' + id + ':' + id]);
	});

	it('never claims the topics of a factory without a namespace', () => {
		__register('rscope/identity', live.stream((_ctx, v) => typeof v === 'string' ? v : fail(), () => [], { replay: true }));
		__register('rscope/leading', live.stream((_ctx, a, b) => slug(a) + ':' + slug(b), () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		for (const name of ['a', 'a:b', 'a:b:c', 'x-a:b']) publish(name, 'set', 1);
		expect(buffered).toEqual([]);
	});

	describe('a helper that builds the whole name', () => {
		const stored = (topics, names) => {
			topics.forEach((topic, i) => __register('rscope/built' + ++n + '-' + i, topic.entry ?? live.stream(topic, () => [], { replay: true })));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			for (const name of names) publish(name, 'set', 1);
			return buffered;
		};
		const T = { inbox: v => 'inbox:' + v, parts: (...parts) => ['parts', ...parts].join(':') };

		it('follows a captured prefix that is set after the declaration', () => {
			let region;
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			__register('rscope/region' + ++n, live.stream((_ctx, v) => region + ':' + v, () => [], { replay: true }));
			region = 'eu';
			publish('eu:' + id, 'set', 2);
			publish('us:' + id, 'set', 3);
			expect(buffered).toEqual(['eu:' + id]);
		});

		it('stores rest arguments, ctx values and checked ctx values', () => {
			expect(stored([
				(_ctx, ...parts) => T.parts(...parts), ctx => 'inbox:' + ctx.user.id, ctx => 'sec' + ':' + uuid(ctx.user.id)
			], ['parts:a:b', 'inbox:u1', 'sec:' + id, 'none:1'])).toEqual(['parts:a:b', 'inbox:u1', 'sec:' + id]);
		});

		it('leaves a name out when a channel names more of it, and keeps it when both name the same', () => {
			const id = ++n;
			expect(stored([
				(_ctx, v) => T.inbox(id + '-' + slug(v)), { entry: live.channel((_ctx, v) => T.inbox(id + '-' + v + ':typing')) },
				{ entry: live.stream((_ctx, v) => T.inbox(id + '-' + v), () => []) }
			], ['inbox:' + id + '-a', 'inbox:' + id + '-a:typing'])).toEqual(['inbox:' + id + '-a']);
		});

		it('does not call the topic function of an owner room for other names', () => {
			const id = ++n;
			let calls = 0;
			const check = v => { calls++; return v; };
			const owned = live.room({ topic: (_ctx, room) => 'owned-' + id + ':' + check(room), owner: true });
			__register('rscope/owned' + id, owned);
			__register('rscope/hall' + id, live.room({ topic: () => 'hall', owner: true }));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			publish('owned-' + id + ':1:owner', 'set', 1);
			calls = 0;
			for (let i = 0; i < 10; i++) publish('elsewhere:' + i, 'set', 1);
			expect(calls).toBe(0);
			publish('hall:owner', 'set', 1);
			expect(buffered).toEqual(['owned-' + id + ':1:owner', 'hall:owner']);
		});

		const code = v => typeof v === 'string' && /^[A-Z]{2}-[0-9]{9}$/.test(v) ? v : fail();
		const CODE = 'AB-123456789';

		it('recognizes names the samples did not show', () => {
			const start = v => (v.startsWith('x') ? 'ext:' : 'int:') + v;
			const named = (kind, v) => (kind === 'vip' ? 'vip:' : 'std:') + kind + ':' + v;
			const names = ['int:a', 'ext:x1', 'inbox:' + CODE, 'inbox:CD-123456789', 'std:gold:1'];
			expect(stored([(_ctx, v) => start(v), (_ctx, kind, v) => named(kind, v), (_ctx, v) => T.inbox(code(v))],
				['other:1', 'inbox:lower', ...names, 'other:2'])).toEqual(names);
		});

		it('recognizes the names of two strict streams that start alike', () => {
			const names = ['inbox:' + CODE, 'inbox:' + CODE + ':notes'];
			expect(stored([(_ctx, v) => T.inbox(v), (_ctx, v) => T.inbox(code(v)) + ':notes'], [...names, 'inbox:a:b'])).toEqual(names);
			expect(stored([(_ctx, v) => 'inbox:' + v, (_ctx, v) => T.inbox(code(v)) + ':notes'], names)).toEqual(names);
		});

		it('leaves a name out that a channel names more of', () => {
			const strict = v => /^[A-Z]{2}(:typing)?$/.test(v) ? T.inbox(v) : fail();
			const loose = (...parts) => /^[A-Z]{2}$/.test(parts[0]) ? T.inbox(parts.join(':')) : fail();
			expect(stored([(_ctx, v) => strict(v), (_ctx, a, b) => loose(a, b), { entry: live.channel((_ctx, v) => 'inbox:' + v + ':typing') }],
				['inbox:AB', 'inbox:AB:typing', 'inbox:AB:open'])).toEqual(['inbox:AB', 'inbox:AB:open']);
		});

		it('still recognizes a strict name behind many names a client chose', () => {
			const chosen = Array.from({ length: 300 }, (_, i) => 'chat-r' + i);
			expect(stored([(_ctx, v) => T.inbox(code(v))], [...chosen, ...chosen.map(name => 'other:' + name), 'inbox:' + CODE])).toEqual(['inbox:' + CODE]);
		});

		it('redacts nothing else once it recognized a name', () => {
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			const org = (v, kind) => 'org:' + v + ':' + kind;
			__register('rscope/org' + ++n, live.stream((_ctx, v) => org(code(v), 'inbox'), () => [], { replay: true, piiRedact: { fields: { email: 'omit' } } }));
			__register('rscope/org-members' + n, live.channel((_ctx, v) => org(code(v), 'members')));
			const row = { id: 1, email: 'a@b.c' };
			for (const kind of ['members', 'inbox', 'members']) publish('org:' + CODE + ':' + kind, 'set', row);
			expect(platform.published.map(entry => entry.data)).toEqual([row, { id: 1 }, row]);
			expect(buffered).toEqual(['org:' + CODE + ':inbox']);
			_resetRedactRegistry();
		});
	});

	it('stores no event of a projected stream whose names it cannot tell', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			__register('rscope/unprojected' + ++n, live.stream((_ctx, v) => 'unproj:' + uuid(v), () => [], { replay: true, transform: row => ({ id: row.id }) }));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			publish('unproj:' + id, 'set', { id: 1, email: 'a@b.c' });
			expect(buffered).toEqual([]);
		} finally { warn.mockRestore(); }
	});

	it('leaves a projected replay stream to its own selector', () => {
		const route = 'rscope/projected' + ++n;
		__register(route, live.stream((_ctx, v) => 'proj' + n + ':' + v, () => [], { replay: true, transform: row => ({ id: row.id }) }));
		__register(route + '/other', live.stream((_ctx, v) => 'proj' + n + ':' + v + ':raw', () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('proj' + n + ':1', 'set', { id: 1, email: 'a' });
		publish('proj' + n + ':1:raw', 'set', { id: 1 });
		expect(buffered).toEqual(['proj' + n + ':1', 'proj' + n + ':1:raw']);
	});

	it.each([
		['the stream itself', '', 0],
		['another stream', 'other', 0],
		['the stream itself, many names ago,', '', 4000],
		['a shared stream', '', 0, 'shared']
	])('stores no row that goes out raw because %s refused the name before', (_label, other, others, scope) => {
		const known = new Set(), start = 'found' + ++n + ':', send = scope ? live.shared.publish : publish, make = v => {
			if (!known.has(v)) throw new Error('Not known');
			return start + v;
		};
		const piiRedact = row => ({ id: row.id });
		__register('rscope/found' + n, live.stream((_ctx, v) => make(v), () => [], { replay: true, scope, ...(!other && { piiRedact }) }));
		if (other) __register('rscope/hidden' + n, live.stream((_ctx, v) => make(v), () => [], { piiRedact }));
		const without = mockPlatform();
		state.cronPlatform = without;
		// The redactor is asked here, and the buffer only later.
		send(start + 'a', 'set', { id: 1, email: 'raw' });
		expect(without.published).toHaveLength(1);
		for (let i = 0; i < others; i++) publish('x'.repeat(490) + i, 'set', 1);
		known.add('a').add('b');
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		for (let i = 0; i < 3; i++) send(start + 'a', 'set', { id: 2, email: 'raw' });
		expect(buffered).toEqual([]);
		send(start + 'b', 'set', { id: 3, email: 'raw' });
		expect(buffered).toEqual([(scope ? '@s/' : '') + start + 'b']);
		expect(platform.published.at(-1).data).toEqual({ id: 3 });
	});

	it('reports a stream again after a development reload', () => {
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record.attributes.stream));
		const { platform } = replayPlatform();
		platform.replay.shared = true;
		state.cronPlatform = platform;
		const route = 'rscope/reload' + ++n;
		const declare = () => { __register(route, live.stream(ctx => ctx.user.box, () => [], { replay: true })); publish('any', 'set', 1); };
		try {
			declare();
			publish('any', 'set', 2);
			expect(records).toEqual([route]);
			_prepareHmr();
			declare();
			expect(records).toEqual([route, route]);
		} finally { restore(); }
	});

	it('stores the names of a stream beside a projected one without a pattern', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const id = ++n;
			__register('rscope/loose' + id, live.stream((_ctx, v) => 'loose' + id + ':' + v, () => [], { replay: true }));
			__register('rscope/shown' + id, live.stream((_ctx, v) => 'loose' + id + ':n' + integer(v), () => [], { replay: true, transform: row => row }));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			publish('loose' + id + ':n5', 'set', 1);
			expect(buffered).toEqual(['loose' + id + ':n5']);
		} finally { warn.mockRestore(); }
	});

	it('leaves a topic to the factory that names more of it, whichever way both are written', () => {
		const loose = (_ctx, v) => 'room-' + v.trim();
		const typing = (_ctx, v) => 'room-' + integer(v) + '-typing';
		__register('rscope/loose', live.stream(loose, () => [], { replay: true }));
		__register('rscope/typing', live.channel(typing));
		__register('rscope/any', live.stream((_ctx, v) => typeof v === 'string' ? v : fail(), () => []));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('room-5-typing', 'set', 1);
		publish('room-5', 'set', 1);
		publish('room-a-typing', 'set', 1);
		expect(buffered).toEqual(['room-5', 'room-a-typing']);
	});

	it.each([
		['its ctx', names => ctx => names.user(ctx.user.id)],
		['an object and a text', names => (_ctx, row, part) => names.part(row.id, part)]
	])('keeps the raw rows of a piiRedact stream whose helper takes %s out of the buffer', (_kind, topic) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const names = { user: v => 'user:' + v, part: (v, part) => 'user:' + v + ':' + part };
			__register('rscope/mine', live.stream(topic(names), () => [], { piiRedact: row => ({ id: row.id }) }));
			__register('rscope/user', live.stream((_ctx, v) => 'user:' + integer(v), () => [], { replay: true }));
			__register('rscope/log', live.stream((_ctx, v) => 'user:' + integer(v) + ':log', () => [], { replay: true }));
			__register('rscope/part', live.stream((_ctx, v, part) => 'user:' + integer(v) + ':' + part, () => [], { replay: true }));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			// Asked for a subscriber before anybody published.
			_reserveReplayTopic('user:bob', true, _buildCtx({ id: 'bob' }, {}, platform, _getCtxHelpers(platform), null))?.(false);
			for (const name of ['user:bob', 'user:alice', 'user:' + 'a'.repeat(600), 'user:a:log', 'user:a:x', 'user:7', 'user:7:x']) publish(name, 'set', { id: 1, email: 'a@b.c' });
			expect(buffered).toEqual(['user:7', 'user:7:x']);
		} finally { warn.mockRestore(); }
	});

	it('stores a name that another replay function makes beside a piiRedact stream it cannot recognize', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const names = { user: v => 'user:' + v };
			__register('rscope/mine', live.stream(ctx => names.user(ctx.user.id), () => [], { piiRedact: row => ({ id: row.id }) }));
			__register('rscope/log', live.stream((_ctx, v) => 'user:' + integer(v) + ':log', () => [], { replay: true }));
			__register('rscope/part', live.stream((_ctx, v, part) => 'user:' + v + ':' + part, () => [], { replay: true }));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			publish('user:a:log', 'set', 1);
			expect(buffered).toEqual(['user:a:log']);
		} finally { warn.mockRestore(); }
	});

	it('stores a name its function refuses beside piiRedact streams that show their names', () => {
		const known = new Set(['a']);
		__register('rscope/listed', live.stream((_ctx, v) => 'listed:' + (known.has(v) ? v : fail()), () => [], { replay: true }));
		for (let i = 0; i < 6; i++) __register('rscope/secret' + i, live.stream((_ctx, v) => `secret${i}:${v}`, () => [], { piiRedact: { fields: { email: 'mask' } } }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('listed:b', 'set', 1);
		expect(buffered).toEqual(['listed:b']);
	});

	it('stores and redacts names that start with any letter', () => {
		const options = { replay: true, piiRedact: row => ({ id: row.id }) };
		__register('rscope/umlaut', live.stream((_ctx, v) => '\u00fcbung:' + v, () => [], options));
		__register('rscope/upper', live.stream((_ctx, v) => 'Zoo:' + v, () => [], options));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		const names = ['\u00fcbung:1', 'Zoo:1', 'zoo:1', '\u00e4:1', ''];
		for (const name of names) publish(name, 'set', { id: 1, email: 'a@b.c' });
		expect(buffered).toEqual(names.slice(0, 2));
		expect(platform.published.map(({ data }) => 'email' in data)).toEqual([false, false, true, true, true]);
	});

	it('asks no other stream about a name no replay stream wants', () => {
		let calls = 0;
		const own = { make: v => 'strict:' + integer(v) };
		__register('rscope/strict', live.stream((_ctx, v) => own.make(v), () => [], { replay: true }));
		for (let i = 0; i < 5; i++) {
			const other = { make: v => { calls++; return 'other' + i + ':' + integer(v); } };
			__register('rscope/other' + i, live.stream((_ctx, v) => other.make(v), () => []));
		}
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('strict:1', 'set', 1);
		const before = calls;
		for (let i = 0; i < 20; i++) publish('foreign:' + i, 'set', 1);
		expect(calls).toBe(before);
		expect(buffered).toEqual(['strict:1']);
	});

	it('stores a name its function refuses beside a piiRedact helper of another namespace', () => {
		const names = { orders: v => 'orders:' + integer(v) };
		__register('rscope/upper', live.stream((_ctx, v) => 'inbox:' + (/^[a-z]+$/.test(v) ? v.toUpperCase() : fail()), () => [], { replay: true }));
		__register('rscope/orders', live.stream((_ctx, v) => names.orders(v), () => [], { piiRedact: { fields: { email: 'mask' } } }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('inbox:ABC', 'set', 1);
		expect(buffered).toEqual(['inbox:ABC']);
	});

	it('stores only the names its function makes when another stream could have them', () => {
		const word = value => /^[a-z]+$/.test(value) ? value : fail();
		__register('rscope/doc', live.stream((_ctx, v) => 'doc:' + v, () => [], { replay: true }));
		__register('rscope/doc2', live.stream((_ctx, v) => 'doc:v2-' + integer(v), () => []));
		__register('rscope/org', live.stream((_ctx, o, kind) => 'org:' + o + ':' + kind, () => [], { replay: true }));
		__register('rscope/cursors', live.channel((_ctx, o) => 'org:' + integer(o) + ':cursors'));
		__register('rscope/room', live.stream((_ctx, v) => 'room:' + integer(v), () => [], { replay: true }));
		__register('rscope/lobby', live.stream((_ctx, v) => 'room:' + word(v), () => []));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		for (const name of ['doc:v2-draft', 'doc:v2-7', 'org:acme:cursors', 'org:7:cursors', 'room:lobby', 'room:7']) publish(name, 'set', 1);
		expect(buffered).toEqual(['doc:v2-draft', 'org:acme:cursors', 'room:7']);
	});

	it('redacts an inferred topic before its event rests in the buffer', () => {
		try {
			__register('rscope/redacted', live.stream((_ctx, v) => 'ns:' + integer(v), () => [], { replay: true, piiRedact: { fields: { ssn: 'omit' } } }));
			const { platform } = replayPlatform();
			const write = vi.spyOn(platform.replay, 'publish');
			state.cronPlatform = platform;
			publish('ns:7', 'created', { id: 7, ssn: 'private' });
			live.tenant('acme').publish('ns:8', 'created', { id: 8, ssn: 'private' });
			expect(write.mock.calls.map(call => call[3])).toEqual([{ id: 7 }, { id: 8 }]);
			expect(JSON.stringify(platform.published)).not.toContain('private');
		} finally { _resetRedactRegistry(); }
	});

	it('redacts default-parameter, rest-parameter, and jittered replay publishes on a cold worker', () => {
		const id = ++n;
		try {
			__register('rscope/def-red' + id, live.stream((_ctx, room = 'main') => 'def-' + id + ':' + room, () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			}));
			__register('rscope/rest-red' + id, live.stream((_ctx, ...parts) => 'rest-' + id + ':' + parts.join(':'), () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			}));
			__register('rscope/jit-red' + id, live.stream((_ctx, v) => 'jit-' + id + ':' + integer(v), () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			}));
			const { platform } = replayPlatform();
			const write = vi.spyOn(platform.replay, 'publish');
			state.cronPlatform = platform;
			const helpers = _getCtxHelpers(platform);
			publish('def-' + id + ':a', 'created', { id: 1, ssn: 'secret-def' });
			publish('rest-' + id + ':a:b', 'created', { id: 2, ssn: 'secret-rest' });
			publish('jit-' + id + ':7', 'created', { id: 3, ssn: 'secret-jit1' }, { jitterMs: 50 });
			helpers.publish('jit-' + id + ':8', 'created', { id: 4, ssn: 'secret-jit2' }, { jitterMs: 50 });
			helpers.publish('def-' + id + ':b', 'created', { id: 5, ssn: 'secret-def-jit' }, { jitterMs: 50 });
			helpers.publishBatched([
				{ topic: 'jit-' + id + ':9', event: 'created', data: { id: 6, ssn: 'secret-batch-jit' }, options: { jitterMs: 50 } }
			]);
			expect(write.mock.calls.map(call => call[3])).toEqual([{ id: 1 }, { id: 2 }]);
			expect(platform.published.map(entry => entry.data)).toEqual([
				{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }
			]);
			expect(JSON.stringify(platform.published)).not.toContain('secret-');
		} finally { _resetRedactRegistry(); }
	});

	it('drops the event and skips invalidation when a replay-pattern redactor throws with onError', async () => {
		const id = ++n;
		const onError = vi.fn();
		let shouldThrow = true;
		const watchLoader = vi.fn(() => []);
		const ws = mockWs({ id: 'u-inval' });
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		try {
			const watchTopic = 'inval-' + id + ':7';
			__register('rscope/err-red' + id, live.stream((_ctx, v) => 'inval-' + id + ':' + integer(v), () => [], {
				replay: true,
				piiRedact: (d) => {
					if (shouldThrow) throw new Error('redactor failed');
					return { ok: d.ok };
				},
				onError
			}));
			__register('rscope/watch' + id, live.stream('watch-' + id, watchLoader, { invalidateOn: [watchTopic] }));
			// Subscribe a client so _topicInvalidationWatch is genuinely armed.
			handleRpc(ws, toArrayBuffer({ rpc: 'rscope/watch' + id, id: 'w1', args: [], stream: true, attach: true }), platform);
			await vi.waitFor(() => expect(watchLoader).toHaveBeenCalledTimes(1));

			const helpers = _getCtxHelpers(platform);
			expect(publish(watchTopic, 'created', { ssn: 'secret' })).toBe(false);
			expect(helpers.publish(watchTopic, 'created', { ssn: 'secret' })).toBe(false);
			expect(helpers.publish(watchTopic, 'created', { ssn: 'secret' }, { jitterMs: 50 })).toBe(false);
			expect(publish(watchTopic, 'created', { ssn: 'secret' }, { jitterMs: 50 })).toBe(false);
			helpers.publishBatched([
				{ topic: watchTopic, event: 'created', data: { ssn: 'secret' } },
				{ topic: watchTopic, event: 'created', data: { ssn: 'secret' }, options: { jitterMs: 50 } }
			]);
			await Promise.resolve();
			expect(buffered).toEqual([]);
			expect(platform.published).toEqual([]);
			expect(onError).toHaveBeenCalledTimes(6);
			expect(watchLoader).toHaveBeenCalledTimes(1);

			// Confirm the armed invalidation watcher actually fires on a non-dropped publish.
			shouldThrow = false;
			expect(publish(watchTopic, 'created', { ok: 1, ssn: 'secret' })).toBe(true);
			await vi.waitFor(() => expect(watchLoader).toHaveBeenCalledTimes(2));
		} finally {
			close(ws, { platform });
			_resetRedactRegistry();
			_resetInvalidationWatch();
		}
	});

	it('redacts cold-worker replay patterns across WRAPPED_FOR_REPLAY, absent replay, relayCoalesced, throttle, and debounce', () => {
		const id = ++n;
		vi.useFakeTimers();
		try {
			__register('rscope/wrap-red' + id, live.stream((_ctx, v) => 'wrap-' + id + ':' + integer(v), () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			}));
			__register('rscope/coal-red' + id, live.stream((_ctx, room = 'main') => 'coal-' + id + ':' + room, () => [], {
				replay: true, coalesceBy: d => d.id, piiRedact: { fields: { ssn: 'omit' } }
			}));

			// Case 1: WRAPPED_FOR_REPLAY proxy
			const wrapped = replayPlatform().platform;
			wrapped[WRAPPED_FOR_REPLAY] = true;
			state.cronPlatform = wrapped;
			publish('wrap-' + id + ':1', 'created', { id: 1, ssn: 'secret-wrap' });
			_getCtxHelpers(wrapped).publish('wrap-' + id + ':2', 'created', { id: 2, ssn: 'secret-wrap-ctx' });
			expect(wrapped.published.map(e => e.data)).toEqual([{ id: 1 }, { id: 2 }]);

			// Case 2: absent platform.replay
			const plain = mockPlatform();
			state.cronPlatform = plain;
			publish('wrap-' + id + ':3', 'created', { id: 3, ssn: 'secret-noreplay' });
			_getCtxHelpers(plain).publish('wrap-' + id + ':4', 'created', { id: 4, ssn: 'secret-noreplay-ctx' });
			expect(plain.published.map(e => e.data)).toEqual([{ id: 3 }, { id: 4 }]);

			// Case 3: coalesceBy + default-param factory + relayCoalesced
			const coalesced = mockPlatform();
			const relayed = [];
			coalesced.relayCoalesced = (topic, event, data, key) => { relayed.push({ topic, event, data, key }); return true; };
			_getCtxHelpers(coalesced).publish('coal-' + id + ':a', 'updated', { id: 5, ssn: 'secret-coal' });
			_getCtxHelpers(coalesced).publishBatched([
				{ topic: 'coal-' + id + ':b', event: 'updated', data: { id: 6, ssn: 'secret-coal-batch' } }
			]);
			expect(relayed.map(r => r.data)).toEqual([{ id: 5 }, { id: 6 }]);

			// Case 4: publishThrottled and publishDebounced
			const td = replayPlatform().platform;
			const tdHelpers = _getCtxHelpers(td);
			tdHelpers.publishThrottled('wrap-' + id + ':7', 'updated', { id: 7, ssn: 'secret-throt' }, 50);
			tdHelpers.publishDebounced('wrap-' + id + ':8', 'updated', { id: 8, ssn: 'secret-deb' }, 50);
			vi.advanceTimersByTime(100);
			expect(td.published.map(e => e.data)).toEqual([{ id: 7 }, { id: 8 }]);
			expect(JSON.stringify([wrapped.published, plain.published, relayed, td.published])).not.toContain('secret-');
		} finally {
			vi.useRealTimers();
			_resetRedactRegistry();
		}
	});

	it('drops without throwing when a replay-pattern redactor throws without onError on publish, batch, and webhook', async () => {
		const id = ++n;
		try {
			const badTopic = 'drop-' + id + ':7';
			const goodTopic = 'plain-' + id;
			__register('rscope/drop-red' + id, live.stream((_ctx, v) => 'drop-' + id + ':' + integer(v), () => [], {
				replay: true,
				piiRedact: () => { throw new Error('boom'); }
			}));
			const { platform, buffered } = replayPlatform();
			state.cronPlatform = platform;
			const helpers = _getCtxHelpers(platform);

			// ctx.publish throws without onError
			expect(() => helpers.publish(badTopic, 'created', { ssn: 'secret' })).toThrow('boom');

			// top-level publish() drops without throwing
			expect(publish(badTopic, 'created', { ssn: 'secret' })).toBe(false);

			// ctx.batch and ctx.publishBatched drop only the failing entry and still deliver subsequent entries
			helpers.batch([
				{ topic: badTopic, event: 'created', data: { ssn: 'secret' } },
				{ topic: goodTopic, event: 'created', data: { ok: 1 } }
			]);
			helpers.publishBatched([
				{ topic: badTopic, event: 'created', data: { ssn: 'secret' }, options: { jitterMs: 50 } },
				{ topic: goodTopic, event: 'created', data: { ok: 2 } }
			]);
			await Promise.resolve();
			expect(buffered).toEqual([]);
			expect(platform.published.map(e => e.data)).toEqual([{ ok: 1 }, { ok: 2 }]);

			// live.webhook drops without throwing and responds 200 OK
			const wh = live.webhook(badTopic, {
				verify: ({ body }) => JSON.parse(body),
				transform: (e) => ({ event: 'created', data: e })
			});
			const res = await wh.handle({ headers: {}, body: JSON.stringify({ ssn: 'secret' }), platform });
			expect(res).toEqual({ status: 200, body: 'OK' });
			expect(buffered).toEqual([]);
			expect(platform.published.map(e => e.data)).toEqual([{ ok: 1 }, { ok: 2 }]);
		} finally { _resetRedactRegistry(); }
	});

	it('does not claim unrelated topics for open leading-segment validators including booleans and hex', () => {
		const alpha = value => typeof value === 'string' && /^[a-z]+$/.test(value) ? value : fail();
		const shortTag = value => typeof value === 'string' && /^[a-z-]{1,8}$/.test(value) ? value : fail();
		const bounded = value => Number.isInteger(value) && value >= 1 && value <= 100000 ? value : fail();
		const hex6 = value => typeof value === 'string' && /^[0-9a-f]{6}$/.test(value) ? value : fail();
		__register('rscope/open-alpha', live.stream((_ctx, a, b) => alpha(a) + ':' + integer(b), () => [], { replay: true }));
		__register('rscope/open-tag', live.stream((_ctx, a, b) => shortTag(a) + ':' + integer(b), () => [], { replay: true }));
		__register('rscope/open-num', live.stream((_ctx, a, b) => bounded(a) + ':' + alpha(b), () => [], { replay: true }));
		__register('rscope/open-bool', live.stream((_ctx, a, b) => { if (!a || !b) fail(); return `${a}:${b}`; }, () => [], { replay: true }));
		__register('rscope/open-hex', live.stream((_ctx, a, b) => hex6(a) + ':' + integer(b), () => [], { replay: true }));
		__register('rscope/real-bool', live.stream((_ctx, flag, b) => {
			if (typeof flag !== 'boolean') fail();
			return flag + ':' + integer(b);
		}, () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		for (const name of ['orders:42', 'chat:1', 'alerts:7', '5:chat', '99:room', 'true:orders', 'false:orders', 'dead01:42', 'true:7', 'false:8', 'a']) {
			publish(name, 'set', 1);
		}
		expect(buffered).toEqual(['true:7', 'false:8']);
	});

	it('bounds the calls for a helper with many arguments', () => {
		const checked = vi.fn(integer), make = (...parts) => 'hi:' + parts.map(value => checked(value)).join(':');
		__register('rscope/high-arity', live.stream((_ctx, a, b, c, d, e, f, g, h) => make(a, b, c, d, e, f, g, h), () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('warm:up', 'set', 1);
		checked.mockClear();
		publish('hi:' + Array.from({ length: 40 }, (_, i) => 'seg' + i + '-' + (i * 10)).join(':'), 'set', 1);
		publish('hi:a-1:b-2:c-3:d-4:e-5:f-6:g-7:h-8:i-9:j-10:k-11:l-12', 'set', 1);
		expect(buffered).toEqual([]);
		expect(checked.mock.calls.length).toBeLessThanOrEqual(2 * 8 * INFERENCE_CALLS);
		publish('hi:1:2:3:4:5:6:7:8', 'set', 1);
		expect(buffered).toEqual(['hi:1:2:3:4:5:6:7:8']);
	});

	it('registers distinct shared-scope helper closures with identical source', () => {
		const id = ++n;
		const make = prefix => (_ctx, roomId) => prefix + roomId;
		__register('rscope/shared-a' + id, live.stream(make('sh-a-' + id + ':'), () => [], { scope: 'shared', replay: true }));
		__register('rscope/shared-b' + id, live.stream(make('sh-b-' + id + ':'), () => [], { scope: 'shared', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		live.shared.publish('sh-a-' + id + ':1', 'set', 1);
		live.shared.publish('sh-b-' + id + ':2', 'set', 2);
		expect(buffered).toEqual(['@s/sh-a-' + id + ':1', '@s/sh-b-' + id + ':2']);
	});

	it('normalizes bigint application sequences and routes sync backend errors through the unconfirmed observer', () => {
		const topic = 'rscope-seq-' + ++n;
		__register('rscope/seq' + n, live.stream(topic, () => [], { replay: true }));
		const { platform } = replayPlatform();
		state.cronPlatform = platform;
		const received = [];
		platform.replay.publish = vi.fn((target, t, event, data, opts) => {
			received.push(opts?.seq);
			if (opts?.seq === 5) {
				const err = Object.assign(new RangeError('out of order'), { code: 'REPLAY_SEQ_NOT_INCREASING' });
				throw err;
			}
			if (opts?.seq === 9) {
				throw new TypeError('internal driver bug: secret-token');
			}
			return { outcome: 'committed', persisted: true, broadcasted: target.publish(t, event, data, opts) };
		});
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record));
		try {
			expect(publish(topic, 'created', { id: 1 }, { seq: 10n })).toBe(true);
			expect(publish(topic, 'created', { id: 2 }, { seq: 5n })).toBe(true);
			expect(received).toEqual([10, 5]);
			expect(typeof platform.published[1].options.seq).toBe('number');
			expect(() => JSON.stringify(platform.published[1])).not.toThrow();
			expect(() => publish(topic, 'created', { id: 3 }, { seq: 9 })).toThrow('Replay publication was not confirmed');
			expect(records.map(r => r.attributes)).toEqual([
				{ outcome: 'storage-rejected', reason: 'REPLAY_SEQ_NOT_INCREASING' },
				{ outcome: 'indeterminate' }
			]);
			expect(JSON.stringify(records)).not.toContain('secret-token');
		} finally { restore(); }
	});

	it('reports an unresolved factory once its lazy module loads', async () => {
		const id = ++n;
		const route = 'rscope/lazy-unresolved' + id;
		const ctxFactory = ctx => ctx.user.box;
		const streamFn = live.stream(ctxFactory, () => [], { replay: true });
		let loaded = false;
		const lazyLoader = Object.assign(async () => { loaded = true; return streamFn; }, { __lazy: true });
		__register(route, lazyLoader);
		__register('rscope/lazy-trigger' + id, live.stream((_ctx, v) => 'lzt-' + id + ':' + integer(v), () => [], { replay: true }));
		const { platform } = replayPlatform();
		state.cronPlatform = platform;
		const basePublish = platform.replay.publish;
		platform.replay.publish = async (...args) => basePublish(...args);
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record));
		const ws = mockWs({ id: 'bob', box: 'lazy-' + id + ':bob' });
		try {
			// Flushing pending patterns via an async replay buffer before the lazy module loads notes ctxFactory without dropping it.
			publish('lzt-' + id + ':7', 'set', 1);
			await Promise.resolve();
			expect(loaded).toBe(false);
			expect(records).toEqual([]);
			// Subscribing loads the lazy module and triggers reporting once.
			handleRpc(ws, toArrayBuffer({ rpc: route, id: 'lazy1', args: [], stream: true, attach: true }), platform);
			await vi.waitFor(() => expect(platform.sent.some(f => f.data?.ok && !f.data.attach)).toBe(true));
			expect(records.map(r => r.attributes.stream)).toEqual([route]);
		} finally { close(ws, { platform }); restore(); }
	});

	it('names every stream whose topics need a subscriber, once, when another process shares the buffer', async () => {
		const route = 'rscope/unresolved' + ++n;
		const byUser = ctx => ctx.user.box;
		__register(route + '/a', live.stream(byUser, () => [], { replay: true }));
		__register(route + '/b', live.stream(byUser, () => [], { merge: 'set', replay: true }));
		const boards = board => `board:${board}`;
		const named = (kind, id) => (kind === 'vip' ? 'vip:' : 'std:') + id;
		const mixed = v => typeof v === 'number' ? 'num:' + v : v;
		__register(route + '/mixed', live.stream((_ctx, v) => mixed(v), () => [], { replay: true }));
		__register(route + '/kind', live.stream((_ctx, kind, id) => named(kind, id), () => [], { replay: true }));
		__register(route + '/user', live.stream(ctx => 'inbox:' + ctx.user.id, () => [], { replay: true }));
		__register(route + '/object', live.stream((_ctx, { board }) => boards(board), () => [], { replay: true }));
		__register(route + '/fine', live.stream((_ctx, v) => 'ok:' + integer(v), () => [], { replay: true }));
		const { platform } = replayPlatform();
		state.cronPlatform = platform;
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record));
		const ws = mockWs({ id: 'alice', box: 'mail:alice' });
		const open = async (path, args) => {
			const before = platform.sent.length;
			handleRpc(ws, toArrayBuffer({ rpc: path, id: path + before, args, stream: true, attach: true }), platform);
			await vi.waitFor(() => expect(platform.sent.slice(before).some(frame => frame.data?.ok && !frame.data.attach)).toBe(true));
		};
		try {
			publish('ok:7', 'set', 1);
			for (let i = 0; i < 2; i++) {
				await open(route + '/a', []);
				await open(route + '/kind', ['vip', 5 + i]);
				await open(route + '/mixed', ['mixed-' + i]);
				await open(route + '/user', []);
				await open(route + '/object', [{ board: 5 + i }]);
				await open(route + '/fine', [7 + i]);
			}
			// One process with its own buffer loses nothing.
			expect(records).toEqual([]);
			const write = platform.replay.publish;
			platform.replay.publish = async (...args) => write(...args);
			publish('ok:7', 'set', 1);
			await open(route + '/a', []);
			expect(records.map(record => record.attributes.stream).sort()).toEqual([route + '/a', route + '/b', route + '/mixed', route + '/object']);
			expect(records.every(record => record.event === 'replay.factory.unresolved')).toBe(true);
			expect(JSON.stringify(records)).not.toContain('alice');
		} finally { close(ws, { platform }); restore(); }
	});

	it('stores converted and object arguments with zero local readers, and reports only names nobody can tell', async () => {
		const id = ++n;
		const routeBase = 'rscope/noreader-' + id;
		__register(routeBase + '/upper', live.stream(
			(_ctx, name) => {
				if (typeof name !== 'string' || !/^[a-z]+$/.test(name)) throw new Error('lowercase only');
				return 'nr-upper-' + id + ':' + name.toUpperCase();
			},
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/obj', live.stream(
			(_ctx, { room }) => 'nr-obj-' + id + ':' + room,
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/obj-strict', live.stream(
			(_ctx, arg) => {
				if (!arg || typeof arg !== 'object' || typeof arg.room !== 'string') throw new Error('object arg required');
				return 'nr-obj-strict-' + id + ':' + arg.room;
			},
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/obj-in', live.stream(
			(_ctx, arg) => {
				if (!arg || typeof arg !== 'object' || !('room' in arg)) throw new Error('room in arg required');
				return 'nr-obj-in-' + id + ':' + arg.room;
			},
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/num', live.stream(
			(_ctx, v) => 'nr-num-' + id + ':' + integer(v),
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/branch-bool', live.stream(
			(_ctx, archived) => archived ? 'nr-tasks-' + id + ':archived' : 'nr-tasks-' + id + ':active',
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/branch-vip', live.stream(
			(_ctx, mode) => mode === 'vip' ? 'nr-chat-' + id + ':vip' : 'nr-chat-' + id + ':public',
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/fallback-page', live.stream(
			(_ctx, page) => {
				const num = Number(page);
				return Number.isInteger(num) && num > 0 ? 'nr-items-' + id + ':' + num : 'nr-items-' + id + ':1';
			},
			() => [],
			{ replay: true }
		));
		__register(routeBase + '/fallback-slug', live.stream(
			(_ctx, slug) => typeof slug === 'string' && /^[a-z]+$/.test(slug) ? 'nr-blog-' + id + ':' + slug : 'nr-blog-' + id + ':home',
			() => [],
			{ replay: true }
		));
		const strict = value => /^[A-Z]{2}-[0-9]{9}$/.test(value) ? 'nr-strict-' + id + ':' + value : fail();
		__register(routeBase + '/strict', live.stream((_ctx, value) => strict(value), () => [], { replay: true }));
		__register(routeBase + '/box', live.stream(ctx => ctx.user.box, () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		const basePublish = platform.replay.publish;
		platform.replay.publish = async (...args) => basePublish(...args);
		state.cronPlatform = platform;
		const records = [];
		const restore = setOperationalEventSink(record => records.push(record));
		try {
			// Exercise ctx.publish (the plain hot path) with zero local readers.
			const ctxHelpers = _getCtxHelpers(platform);
			ctxHelpers.publish('nr-upper-' + id + ':ROME', 'set', 1);
			ctxHelpers.publish('nr-obj-' + id + ':alpha', 'set', 2);
			ctxHelpers.publish('nr-obj-strict-' + id + ':beta', 'set', 3);
			ctxHelpers.publish('nr-obj-in-' + id + ':gamma', 'set', 4);
			ctxHelpers.publish('nr-num-' + id + ':7', 'set', 5);
			ctxHelpers.publish('nr-tasks-' + id + ':archived', 'set', 6);
			ctxHelpers.publish('nr-chat-' + id + ':public', 'set', 7);
			ctxHelpers.publish('nr-items-' + id + ':9', 'set', 8);
			ctxHelpers.publish('nr-blog-' + id + ':news', 'set', 9);
			ctxHelpers.publish('nr-strict-' + id + ':AB-123456789', 'set', 10);
			expect(buffered).toEqual([
				'nr-upper-' + id + ':ROME',
				'nr-obj-' + id + ':alpha',
				'nr-obj-strict-' + id + ':beta',
				'nr-obj-in-' + id + ':gamma',
				'nr-num-' + id + ':7',
				'nr-tasks-' + id + ':archived',
				'nr-chat-' + id + ':public',
				'nr-items-' + id + ':9',
				'nr-blog-' + id + ':news',
				'nr-strict-' + id + ':AB-123456789'
			]);
			expect(records.map(r => r.attributes.stream)).toEqual([routeBase + '/box']);
			expect(records.every(r => r.event === 'replay.factory.unresolved')).toBe(true);
		} finally { restore(); }
	});

	it('warns about a missing replay extension only for a registered topic, not for a pattern match or an implicit flag', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const id = ++n;
			__register('rscope/warn-room' + id, live.stream((ctx, roomId) => 'rscope-wroom-' + id + ':' + roomId, async () => [], { merge: 'crud', key: 'id', replay: true }));
			__register('rscope/warn-flag' + id, live.flag('rscope-wflag-' + id, false));
			__register('rscope/warn-static' + id, live.stream('rscope-wstatic-' + id, async () => [], { merge: 'crud', key: 'id', replay: true }));
			const platform = mockPlatform();
			state.cronPlatform = platform;
			publish('rscope-wroom-' + id + ':1', 'created', { id: 1 });
			live.tenant('acme').publish('rscope-wflag-' + id, 'set', true);
			const missing = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('exposes no `platform.replay`'));
			expect(missing()).toEqual([]);
			live.tenant('acme').publish('rscope-wstatic-' + id, 'created', { id: 1 });
			expect(missing()).toHaveLength(1);
			expect(platform.published).toHaveLength(3);
		} finally {
			warn.mockRestore();
		}
	});

	it('preserves replay routing across helper-built factories and multiple owner rooms sharing closure source text', () => {
		const id = ++n;
		const makeStream = (pfx) => live.stream((ctx, roomId) => pfx + ':' + roomId, async () => [], { merge: 'crud', key: 'id', replay: true });
		__register('rscope/helper-a' + id, makeStream('rscope-ha-' + id));
		const roomA = live.room({ topic: (ctx, roomId) => 'rscope-game-' + id + ':' + roomId, owner: true });
		__register('rscope/room-a' + id, roomA);

		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish('rscope-ha-' + id + ':1', 'created', { id: 1 });
		publish('rscope-game-' + id + ':7:owner', 'set', { key: 'alice' });

		// Registering a second helper-built stream and a second owner room must not evict the first.
		__register('rscope/helper-b' + id, makeStream('rscope-hb-' + id));
		const roomB = live.room({ topic: (ctx, roomId) => 'rscope-lobby-' + id + ':' + roomId, owner: true });
		__register('rscope/room-b' + id, roomB);

		publish('rscope-ha-' + id + ':2', 'created', { id: 2 });
		publish('rscope-hb-' + id + ':3', 'created', { id: 3 });
		publish('rscope-game-' + id + ':7:owner', 'set', { key: 'bob' });
		publish('rscope-lobby-' + id + ':9:owner', 'set', { key: 'carol' });

		expect(buffered).toEqual([
			'rscope-ha-' + id + ':1',
			'rscope-game-' + id + ':7:owner',
			'rscope-ha-' + id + ':2',
			'rscope-hb-' + id + ':3',
			'rscope-game-' + id + ':7:owner',
			'rscope-lobby-' + id + ':9:owner'
		]);
	});

	it('does not probe factory streams when platform.replay is absent and warns once after subscribe', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const id = ++n;
			let factoryCalls = 0;
			const route = 'rscope/noprobe' + id;
			__register(route, live.stream((ctx, roomId) => {
				factoryCalls++;
				return 'rscope-noprobe-' + id + ':' + roomId;
			}, async () => [], { merge: 'crud', key: 'id', replay: true }));
			const platform = mockPlatform(); // no platform.replay
			state.cronPlatform = platform;
			realtime({ tenant: (user) => user.org ?? null });

			// Pre-subscribe publish and confirmed check must neither probe nor warn.
			publish('rscope-noprobe-' + id + ':42', 'created', { id: 1 });
			expect(_confirmedReplayPublish(platform, 'rscope-noprobe-' + id + ':42', 'created', { id: 1 })).toBe(false);
			expect(factoryCalls).toBe(0);
			const missing = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('exposes no `platform.replay`'));
			expect(missing()).toEqual([]);

			// Subscribe invokes the factory exactly once (no eager pattern probing).
			const ws = mockWs({ id: 'u1', org: 'acme' });
			handleRpc(ws, toArrayBuffer({ rpc: route, id: 'sub1', args: ['42'], stream: true, attach: true }), platform);
			await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
			expect(factoryCalls).toBe(1);

			// Post-subscribe publishes warn once (deduped across raw and scoped forms) with zero extra factory calls.
			publish('rscope-noprobe-' + id + ':42', 'created', { id: 2 });
			live.tenant('acme').publish('rscope-noprobe-' + id + ':42', 'created', { id: 3 });
			publish('@t/beta/rscope-noprobe-' + id + ':42', 'created', { id: 4 });
			expect(missing()).toHaveLength(1);
			expect(factoryCalls).toBe(1);
			close(ws, { platform });
		} finally {
			warn.mockRestore();
		}
	});

	it('drops and restores the names of replay streams across reloads', () => {
		const id = ++n;
		const declareAll = () => {
			live.stream((ctx, roomId) => 'hmr-rep-' + id + '-' + roomId, async () => [], { replay: true });
			live.channel((ctx, roomId) => 'hmr-rep-' + id + '-' + roomId + '-typing');
		};
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		const stored = () => {
			buffered.length = 0;
			publish('hmr-rep-' + id + '-1', 'set', 1);
			publish('hmr-rep-' + id + '-1-typing', 'set', 1);
			return buffered.slice();
		};
		for (let i = 0; i < 3; i++) {
			_prepareHmr();
			expect(stored()).toEqual([]);
			declareAll();
			expect(stored()).toEqual(['hmr-rep-' + id + '-1']);
		}
		const snap = _prepareHmr();
		expect(stored()).toEqual([]);
		_restoreHmr(snap);
		expect(stored()).toEqual(['hmr-rep-' + id + '-1']);
	});

	it('clears and restores resolved inferred patterns across HMR reloads while keeping topicMetadata families', async () => {
		vi.resetModules();
		try {
			const srv = await import('../src/server.js');
			const st = await import('../src/server/state.js');
			const rr = await import('../src/server/replay-routing.js');
			const { platform, buffered } = replayPlatform();
			st.state.cronPlatform = platform;
			srv.realtime({ topicMetadata: { families: [{ prefix: 'famhmr:', replay: true }] } });
			srv.__register('rscope/hmr-inf', srv.live.stream((_ctx, v) => 'hmrinf:' + integer(v), () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			}));
			// Resolve the inferred pattern before HMR.
			srv.publish('hmrinf:1', 'created', { id: 1, ssn: 'secret1' });
			srv.publish('famhmr:1', 'created', { id: 1 });
			expect(buffered).toEqual(['hmrinf:1', 'famhmr:1']);
			expect(JSON.stringify(platform.published[0])).not.toContain('secret1');

			// HMR removes replay from the stream: stale resolved pattern must not intercept publishes,
			// while process-level topicMetadata families continue routing.
			const snap = srv._prepareHmr();
			buffered.length = 0;
			srv.publish('hmrinf:2', 'created', { id: 2 });
			srv.publish('famhmr:2', 'created', { id: 2 });
			expect(buffered).toEqual(['famhmr:2']);

			// Failed reload restored via _restoreHmr brings back the resolved inferred pattern and redactor.
			srv._restoreHmr(snap);
			buffered.length = 0;
			platform.published.length = 0;
			srv.publish('hmrinf:3', 'created', { id: 3, ssn: 'secret3' });
			expect(buffered).toEqual(['hmrinf:3']);
			expect(JSON.stringify(platform.published[0])).not.toContain('secret3');
			rr._resetReplayRouting();
			srv._resetRedactRegistry();
		} finally {
			vi.resetModules();
		}
	});

	it('reinstalls replay patterns, redactors, transformTopic, and channel owners for unchanged cached modules across HMR', async () => {
		const id = ++n;
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		try {
			// Evaluate cached live exports once (simulating unchanged modules kept in Vite's SSR cache).
			const cachedReplay = live.stream((_ctx, v) => 'hmrcache-' + id + ':' + integer(v), () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			});
			const cachedTransform = live.stream((_ctx, v) => 'hmrproj-' + id + ':' + v, () => [], {
				replay: true,
				transform: d => ({ ok: d.ok }),
				transformTopic: t => t.startsWith('hmrproj-' + id + ':')
			});
			const cachedLoose = live.stream((_ctx, v) => 'hmrmix-' + id + '-' + v.trim(), () => [], { replay: true });
			const cachedChannel = live.channel((_ctx, v) => 'hmrmix-' + id + '-' + integer(v) + '-typing');

			__register('rscope/c-rep' + id, cachedReplay);
			__register('rscope/c-proj' + id, cachedTransform);
			__register('rscope/c-loose' + id, cachedLoose);
			__register('rscope/c-chan' + id, cachedChannel);

			// Simulate editing an unrelated file under the real HMR reload barrier:
			// _beginHmrReload() + _prepareHmr() clears module patterns, then the regenerated
			// registry re-registers cached eager exports and lazy wrappers without deadlocking.
			const finishReload = _beginHmrReload();
			const start = monotonicNow();
			try {
				const snap = _prepareHmr();
				__register('rscope/c-rep' + id, Object.assign(async () => cachedReplay, { __lazy: true }));
				__register('rscope/c-proj' + id, cachedTransform);
				__register('rscope/c-loose' + id, Object.assign(async () => cachedLoose, { __lazy: true }));
				__register('rscope/c-chan' + id, Object.assign(async () => cachedChannel, { __lazy: true }));
				await _rehydrateHmrStreams(snap);
			} finally {
				finishReload();
			}
			expect(monotonicNow() - start).toBeLessThan(1000);

			publish('hmrcache-' + id + ':7', 'created', { id: 7, ssn: 'secret-cached' });
			publish('hmrproj-' + id + ':a', 'created', { ok: 1, extra: 2 });
			publish('hmrmix-' + id + '-5', 'created', { id: 1 });
			publish('hmrmix-' + id + '-5-typing', 'typing', { u: 1 });

			expect(buffered).toEqual([
				'hmrcache-' + id + ':7',
				'hmrproj-' + id + ':a',
				'hmrmix-' + id + '-5'
			]);
			expect(JSON.stringify(platform.published)).not.toContain('secret-cached');
			expect(platform.published[1].data).toEqual({ ok: 1 });
		} finally {
			_resetRedactRegistry();
		}
	});

	it('fails closed when a replay-only topicMetadata family overlaps an inferred piiRedact replay stream', async () => {
		vi.resetModules();
		try {
			const srv = await import('../src/server.js');
			const st = await import('../src/server/state.js');
			const rr = await import('../src/server/replay-routing.js');
			const ctxMod = await import('../src/server/ctx.js');
			const { platform, buffered } = replayPlatform();
			st.state.cronPlatform = platform;
			srv.realtime({ topicMetadata: { families: [{ prefix: 'famred:', replay: true }] } });
			srv.__register('rscope/fam-red', srv.live.stream((_ctx, v) => 'famred:' + integer(v), () => [], {
				replay: true, piiRedact: { fields: { ssn: 'omit' } }
			}));
			expect(() => ctxMod._getCtxHelpers(platform).publish('famred:7', 'created', { id: 7, ssn: 'secret' }))
				.toThrow(/Redactor conflicts with its topicMetadata family/);
			expect(srv.publish('famred:7', 'created', { id: 7, ssn: 'secret' })).toBe(false);
			expect(buffered).toEqual([]);
			expect(platform.published).toEqual([]);
			// The stream keeps its redactor while a reload declares it again.
			const finish = srv._beginHmrReload();
			srv._prepareHmr();
			expect(srv.publish('famred:7', 'created', { id: 7, ssn: 'secret' })).toBe(false);
			finish();
			expect(buffered).toEqual([]);
			expect(platform.published).toEqual([]);
			rr._resetReplayRouting();
			srv._resetRedactRegistry();
		} finally {
			vi.resetModules();
		}
	});
});

it('reports failed or unrecognized receipts in production without exposing payload or backend details', async () => {
	vi.stubEnv('NODE_ENV', 'production');
	vi.resetModules();
	const records = [];
	const restore = setOperationalEventSink(record => records.push(record));
	try {
		const { _IS_DEV } = await import('../src/server/env.js');
		expect(_IS_DEV).toBe(false);
		const { _maybeReplayPublish, _declareReplayTopic } = await import('../src/server/replay-routing.js');
		const topic = 'private-room';
		_declareReplayTopic(topic);
		const platform = mockPlatform();
		platform.replay = { publish: vi.fn()
			.mockResolvedValueOnce({ outcome: 'storage-rejected', persisted: false, broadcasted: false, error: 'private-storage' })
			.mockReturnValueOnce({ outcome: 'private-unknown' })
			.mockReturnValueOnce(true)
		};
		for (let i = 0; i < 3; i++) {
			expect(_maybeReplayPublish(platform, topic, 'created', { key: 'private-data' })).toBe(true);
			await Promise.resolve();
		}
		expect(records.map(record => record.attributes)).toEqual([
			{ outcome: 'storage-rejected' }, { outcome: 'indeterminate' }, { outcome: 'indeterminate' }
		]);
		expect(JSON.stringify(records)).not.toContain('private');
		expect(platform.replay.publish).toHaveBeenCalledTimes(3);
		expect(platform.published).toHaveLength(1);
	} finally {
		restore();
		vi.unstubAllEnvs();
		vi.resetModules();
	}
});
