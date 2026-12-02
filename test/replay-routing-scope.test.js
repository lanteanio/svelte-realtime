// A publish to a replay stream's topic writes the replay buffer whether or not
// the publishing process has a local subscriber of that topic: tenant-scoped
// wire topics resolve to their logical topic, and a stream with a topic
// factory registers its topic pattern at declaration. Asserts on the calls to
// `platform.replay.publish`, since a live frame carries a seq either way.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { live, realtime, handleRpc, close, __register, publish } from '../src/server.js';
import { state } from '../src/server/state.js';
import { _confirmedReplayPublish, _registeredReplayTopicCount, _registerReplayTopic, _resetReplayRouting } from '../src/server/replay-routing.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { mockPlatform } from './helpers/mock-platform.js';

let n = 0;
let saved;

function replayPlatform() {
	const platform = mockPlatform();
	const buffered = [];
	platform.replay = {
		publish(target, topic, event, data) { buffered.push(topic); return target.publish(topic, event, data); },
		seq: async () => 0,
		since: async () => null
	};
	return { platform, buffered };
}

beforeEach(() => { saved = state.cronPlatform; });
afterEach(() => { state.cronPlatform = saved; _resetReplayRouting(); _resetTenantResolver(); });

describe('replay buffer routing for a publisher without a local subscriber', () => {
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
		expect(() => live.flag('@t/nested/leaf', false)).toThrow(/reserved tenant prefix '@t\/'/);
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
		const buffers = new Map();
		const seqs = new Map();
		platform.replay = {
			publish(target, wireTopic, event, data) {
				const next = (seqs.get(wireTopic) || 0) + 1;
				seqs.set(wireTopic, next);
				const list = buffers.get(wireTopic) || [];
				list.push({ seq: next, event, data });
				buffers.set(wireTopic, list);
				return target.publish(wireTopic, event, data, { seq: next });
			},
			seq: async (wireTopic) => seqs.get(wireTopic) || 0,
			since: async (wireTopic, afterSeq) => (buffers.get(wireTopic) || []).filter((entry) => entry.seq > afterSeq)
		};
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
		handleRpc(acmeReader, toArrayBuffer({ rpc: streamRoute, id: 'res1', args: [], stream: true, seq: 1 }), platform);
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
		__register(route, live.stream(ctx => prefix + ctx.user.id, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		realtime({ tenant: user => user.org });
		const ws = mockWs({ id: 'alice', org: 'first' });
		handleRpc(ws, toArrayBuffer({ rpc: route, id: 'sub', args: [], stream: true, attach: true }), platform);
		await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
		live.tenant('first').publish(prefix + 'alice', 'set', 1);
		live.tenant('second').publish(prefix + 'alice', 'set', 2);
		close(ws, { platform });
		expect(buffered).toEqual(['@t/first/' + prefix + 'alice']);
	});

	it('isolates unscoped context-dependent dynamic topics from tenants and bounds dynamic registrations', async () => {
		const prefix = 'rscope-unscoped-dyn-' + ++n + ':';
		const route = 'rscope/unscoped-dyn' + n;
		__register(route, live.stream(ctx => prefix + ctx.user.id, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		realtime({ tenant: user => user.org ?? null });
		const ws = mockWs({ id: 'alice', org: null });
		handleRpc(ws, toArrayBuffer({ rpc: route, id: 'sub-null', args: [], stream: true, attach: true }), platform);
		await vi.waitFor(() => expect(platform.sent.at(-1)?.data.ok).toBe(true));
		publish(prefix + 'alice', 'set', 1);
		live.tenant('acme').publish(prefix + 'alice', 'set', 2);
		close(ws, { platform });
		expect(buffered).toEqual([prefix + 'alice']);

		for (let i = 0; i < 10005; i++) _registerReplayTopic(`@t/t${i}/dyn-cap-${n}:${i}`);
		expect(_registeredReplayTopicCount()).toBe(10000);
		buffered.length = 0;
		live.tenant('t10004').publish(`dyn-cap-${n}:10004`, 'set', 1);
		live.tenant('t0').publish(`dyn-cap-${n}:0`, 'set', 2);
		expect(buffered).toEqual([`@t/t10004/dyn-cap-${n}:10004`]);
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

	it('leaves a factory that reads ctx to its subscribe-time registration', () => {
		const prefix = 'rscope-user-' + ++n + ':';
		__register('rscope/user' + n, live.stream((ctx) => prefix + ctx.user.id, async () => [], { merge: 'crud', key: 'id', replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		publish(prefix + 'u1', 'created', { id: 1 });
		expect(buffered).toEqual([]);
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
});
