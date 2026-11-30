// A publish to a replay stream's topic writes the replay buffer whether or not
// the publishing process has a local subscriber of that topic: tenant-scoped
// wire topics resolve to their logical topic, and a stream with a topic
// factory registers its topic pattern at declaration. Asserts on the calls to
// `platform.replay.publish`, since a live frame carries a seq either way.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { live, realtime, handleRpc, close, __register, publish } from '../src/server.js';
import { state } from '../src/server/state.js';
import { _registeredReplayTopicCount, _resetReplayRouting } from '../src/server/replay-routing.js';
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

	it('preserves a static logical name that itself starts with a tenant prefix', () => {
		const leaf = 'rscope-' + ++n;
		const topic = '@t/nested/' + leaf;
		__register('rscope/nested' + n, live.stream(topic, async () => [], { replay: true }));
		const { platform, buffered } = replayPlatform();
		state.cronPlatform = platform;
		const registered = _registeredReplayTopicCount();
		publish(topic, 'set', 1);
		live.tenant('outer').publish(topic, 'set', 2);
		live.tenant('outer').publish(leaf, 'set', 3);
		live.tenant('nested').publish(leaf, 'set', 4);
		expect(buffered).toEqual([topic, '@t/outer/' + topic]);
		expect(_registeredReplayTopicCount()).toBe(registered);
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
});
