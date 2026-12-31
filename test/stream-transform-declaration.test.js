import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	live,
	close,
	handleRpc,
	_beginHmrReload,
	__directCall,
	__register,
	__registerAggregate,
	__registerDerived,
	__registerCron,
	_tickCron,
	setCronPlatform,
	publish,
	setBus,
	_activateDerived,
	_prepareHmr,
	_restoreHmr,
	_resetCoalesceRegistry,
	_resetRedactRegistry,
	_resetReplayRouting,
	_resetTransformRegistry
} from '../src/server.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { _getCtxHelpers } from '../src/server/ctx.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { createTestEnv } from '../src/testing.js';
import { holdCronClock } from './helpers/cron-clock.js';

let env;

beforeEach(() => {
	_resetCoalesceRegistry();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetReplayRouting();
});

afterEach(() => {
	setBus(null);
	setCronPlatform(null);
	_resetTenantResolver();
	vi.restoreAllMocks();
	env?.cleanup();
	_prepareHmr();
	_resetCoalesceRegistry();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetReplayRouting();
});

function setup(topic, options = {}) {
	env = createTestEnv();
	const stream = live.stream(topic, () => null, {
		merge: 'set',
		transform: value => ({ id: value.id }),
		...options
	});
	env.register('rows', {
		stream,
		write: live((ctx, destination, value, method = 'publish') => {
			if (method === 'batch') return ctx.batch([{ topic: destination, event: 'set', data: value }]);
			if (method === 'publishBatched') return ctx.publishBatched([{ topic: destination, event: 'set', data: value }]);
			if (method === 'publishThrottled') return ctx.publishThrottled(destination, 'set', value, 5);
			if (method === 'publishDebounced') return ctx.publishDebounced(destination, 'set', value, 5);
			return ctx.publish(destination, 'set', value);
		})
	});
	return env.connect({ id: 'publisher', org: 'acme' });
}

describe('declared stream transforms', () => {
	it.each(['publish', 'batch', 'publishBatched'])('projects a static topic before its first local subscription through %s', async method => {
		const publisher = setup('rows:one');
		const publishSpy = vi.spyOn(env.platform, method === 'publish' ? 'publish' : 'batch');
		await publisher.call('rows/write', 'rows:one', { id: 7, secret: 'wide' }, method);
		await vi.waitFor(() => expect(publishSpy).toHaveBeenCalled());
		if (method === 'publish') expect(publishSpy).toHaveBeenCalledWith('rows:one', 'set', { id: 7 }, undefined);
		else expect(publishSpy.mock.calls[0][0]).toEqual([{ topic: 'rows:one', event: 'set', data: { id: 7 } }]);
	});

	it('resolves a literal-prefix factory without claiming a static sibling', async () => {
		const publisher = setup((_ctx, id) => `rows:${id}`);
		env.register('summary', { stream: live.stream('rows:summary', () => null, { merge: 'set' }) });
		const relay = vi.spyOn(env.platform, 'publish');
		await publisher.call('rows/write', 'rows:one', { id: 7, secret: 'wide' });
		await publisher.call('rows/write', 'rows:summary', { id: 8, total: 3 });
		await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2));
		expect(relay.mock.calls.map(call => call[2])).toEqual([{ id: 7 }, { id: 8, total: 3 }]);
	});

	it.each(['publishThrottled', 'publishDebounced'])('projects a deferred %s before the first local subscription', async method => {
		const publisher = setup('rows:one');
		const publishSpy = vi.spyOn(env.platform, 'publish');
		await publisher.call('rows/write', 'rows:one', { id: 9, secret: 'wide' }, method);
		await vi.waitFor(() => expect(publishSpy).toHaveBeenCalled());
		expect(publishSpy).toHaveBeenCalledWith('rows:one', 'set', { id: 9 }, { seq: false });
	});

	it('projects an out-of-band publish before the first local subscription', () => {
		setup('rows:one');
		_activateDerived(env.platform);
		const publishSpy = vi.spyOn(env.platform, 'publish');
		publish('rows:one', 'set', { id: 10, secret: 'wide' });
		expect(publishSpy).toHaveBeenCalledWith('rows:one', 'set', { id: 10 }, undefined);
	});

	it('projects an inbound webhook before the first local subscription', async () => {
		setup('rows:one');
		const publishSpy = vi.spyOn(env.platform, 'publish');
		const webhook = live.webhook('rows:one', {
			verify: () => ({ id: 11, secret: 'wide' }),
			transform: event => ({ event: 'set', data: event })
		});
		await webhook.handle({ body: '', headers: {}, platform: env.platform });
		expect(publishSpy).toHaveBeenCalledWith('rows:one', 'set', { id: 11 }, { seq: false });
	});

	it('restores declaration metadata after a failed reload', async () => {
		const publisher = setup('rows:one');
		const snapshot = _prepareHmr();
		live.stream('rows:one', () => null, { merge: 'set', transform: () => ({ id: 'wrong' }) });
		_restoreHmr(snapshot);
		const publishSpy = vi.spyOn(env.platform, 'publish');
		await publisher.call('rows/write', 'rows:one', { id: 12, secret: 'wide' });
		expect(publishSpy).toHaveBeenCalledWith('rows:one', 'set', { id: 12 }, undefined);
	});

	it.each(['publish', 'batch', 'publishBatched'])('selects logical tenant names and redacts after projection through %s', async method => {
		_setTenantResolver(user => user.org);
		const selector = vi.fn(topic => topic === 'acme:one');
		const publisher = setup((ctx, id) => ctx.user.org + ':' + id, {
			transformTopic: selector,
			transform: value => ({ id: value.id, hidden: value.secret }),
			piiRedact: { fields: { hidden: 'omit' } },
			replay: true
		});
		const replay = vi.fn();
		env.platform.replay = { publish: replay };
		await publisher.call('rows/write', 'acme:one', { id: 8, secret: 'wide' }, method);
		expect(selector).toHaveBeenCalledWith('acme:one');
		expect(replay).toHaveBeenCalledExactlyOnceWith(expect.anything(), '@t/acme/acme:one', 'set', { id: 8 });
	});

	it('rejects invalid selectors and overlapping projections before any write', () => {
		const transform = value => value.id;
		const topic = ctx => ctx.user.feed;
		for (const transformTopic of [42, async () => true]) {
			expect(() => live.stream(topic, () => [], { transform, transformTopic })).toThrow(/transformTopic/);
		}
		expect(() => live.stream('fixed', () => [], { transform, transformTopic: () => true })).toThrow(/transformTopic/);
		expect(() => live.stream(topic, () => [], { transformTopic: () => true })).toThrow(/transformTopic/);
		const platform = mockPlatform();
		delete platform.publishBatched;
		const { publish } = _getCtxHelpers(platform);
		live.stream(topic, () => [], { transform, transformTopic: name => name === 'nonBoolean' ? 'yes' : name.startsWith('rows:') });
		live.stream((_ctx, id) => 'rows:' + id, () => [], { transform: value => value.other });
		expect(() => publish('nonBoolean', 'set', {})).toThrow(/boolean/);
		expect(() => publish('rows:one', 'set', {})).toThrow(/Ambiguous/);
		expect(platform.published).toHaveLength(0);
	});

	it('refuses to subscribe to a topic that its explicit selector cannot protect', async () => {
		const ws = mockWs({ id: 'member' });
		const platform = mockPlatform();
		__register('mod/rows', live.public(live.stream(ctx => 'rows:' + ctx.user.id, () => [], {
			transform: row => row.id,
			transformTopic: topic => topic.startsWith('other:')
		})));
		handleRpc(ws, toArrayBuffer({ rpc: 'mod/rows', args: [], stream: true, id: 'open' }), platform);
		await vi.waitFor(() => expect(platform.sent.find(frame => frame.event === 'open')?.data.ok).toBe(false));
		expect(ws.isSubscribed('rows:member')).toBe(false);
	});

	it('drops failed deferred projections and propagates synchronous errors without publishing a raw value', () => {
		const platform = mockPlatform();
		_activateDerived(platform);
		const error = new Error('bad row');
		const onError = vi.fn();
		live.stream('bad', () => [], { transform() { throw error; } });
		live.stream('observed', () => [], { transform() { throw error; }, onError });
		expect(() => publish('bad', 'set', { secret: 1 })).toThrow(error);
		expect(publish('observed', 'set', { secret: 1 })).toBe(false);
		_getCtxHelpers(platform).publishThrottled('observed', 'set', { secret: 1 }, 5);
		expect(onError).toHaveBeenCalledTimes(2);
		expect(platform.published).toHaveLength(0);
	});

	it('honors an exact opaque subscription and diagnoses missing remote coverage', async () => {
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const publisher = setup((ctx, id) => ctx.user.org + ':' + id);
		expect(warning.mock.calls.join(' ')).toContain('transformTopic');
		const reader = env.connect({ id: 'reader', org: 'acme' });
		await reader.subscribe('rows/stream', 'one').waitFor(value => value === null);
		const event = vi.spyOn(env.platform, 'publish');
		await publisher.call('rows/write', 'acme:one', { id: 12, secret: 'wide' });
		expect(event).toHaveBeenCalledWith('acme:one', 'set', { id: 12 }, undefined);
	});

	it('does not claim another literal or factory owner sharing the same prefix', () => {
		const platform = mockPlatform();
		delete platform.publishBatched;
		const { publish } = _getCtxHelpers(platform);
		live.stream((_ctx, id) => 'room-' + id, () => [], { transform: row => row.id });
		live.channel((_ctx, id) => 'room-' + id + '-typing');
		live.channel('room-stats');
		live.channel(() => 'room-summary');
		for (const topic of ['room-abc', 'room-abc-typing', 'room-stats', 'room-summary', 'room-a/b', 'room-a:b']) {
			publish('@t/org/' + topic, 'set', { id: 7 });
		}
		expect(platform.published.map(p => p.data)).toEqual([7, { id: 7 }, { id: 7 }, { id: 7 }, 7, 7]);
	});

	it('reinstalls a cached declaration after resolving a lazy wrapped handler, then forgets it on removal', async () => {
		const platform = mockPlatform();
		delete platform.publishBatched;
		const { publish } = _getCtxHelpers(platform);
		const wrapped = live.public(live.stream('feed', () => [], { transform: row => row.id }));
		_prepareHmr();
		__register('mod/feed', Object.assign(async () => wrapped, { __lazy: true }));
		await __directCall('mod/feed', [], platform);
		publish('feed', 'set', { id: 2 });
		_prepareHmr();
		publish('feed', 'set', { id: 3 });
		expect(platform.published.map(p => p.data)).toEqual([2, { id: 3 }]);
	});

	it('applies only the current projection when the same dynamic handler is registered again', () => {
		const platform = mockPlatform();
		_activateDerived(platform);
		const register = n => __register('feed/load', live.stream((_ctx, id) => 'rows:' + id, () => [], { transform: () => n }));
		register(1);
		publish('rows:one', 'set', { secret: true });
		register(2);
		publish('rows:one', 'set', { secret: true });
		expect(platform.published.map(p => p.data)).toEqual([1, 2]);
	});

	it('blocks in-flight writes to projected topics during reload and restores active metadata only on rollback', async () => {
		setup('rows:one');
		const reader = env.connect({ id: 'reader' });
		await reader.subscribe('rows/stream').waitFor(value => value === null);
		const platform = mockPlatform();
		_activateDerived(platform);
		live.stream((_ctx, id) => 'updates-' + id, () => [], { transform: row => row.id });
		live.channel((_ctx, id) => 'updates-' + id + '-typing');
		const finish = _beginHmrReload();
		try {
			const snapshot = _prepareHmr();
			expect(() => publish('rows:one', 'set', { secret: true })).toThrow(/reloading/);
			expect(() => publish('updates-org/one', 'set', { secret: true })).toThrow(/reloading/);
			publish('updates-a-typing', 'set', 8);
			_restoreHmr(snapshot);
		} finally { finish(); }
		publish('rows:one', 'set', { id: 1, secret: true });
		_prepareHmr();
		live.stream('rows:one', () => []);
		publish('rows:one', 'set', { id: 2, extra: true });
		expect(platform.published.map(p => p.data)).toEqual([8, { id: 1 }, { id: 2, extra: true }]);
	});

	it('preserves active opaque bindings over a cached reload and a same-socket resubscribe', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const ws = mockWs({ id: 'm' });
		const platform = mockPlatform();
		_activateDerived(platform);
		const path = 'mod/rows';
		const create = transform => live.public(live.stream((ctx, id) => ctx.user.id + ':' + id, () => [], { transform }));
		const cached = create(row => row.id);
		const subscribe = async id => {
			handleRpc(ws, toArrayBuffer({ rpc: path, id, stream: true, args: ['one'] }), platform);
			await vi.waitFor(() => expect(platform.sent.find(frame => frame.event === id)?.data.ok).toBe(true));
		};
		__register(path, cached);
		await subscribe('before');
		publish('m:one', 'set', { id: 1 });
		_prepareHmr();
		__register(path, cached);
		publish('m:one', 'set', { id: 2 });
		await subscribe('again');
		publish('m:one', 'set', { id: 3 });
		_prepareHmr();
		__register(path, create(row => row.id + 10));
		publish('m:one', 'set', { id: 4 });
		close(ws, { platform });
		publish('m:one', 'set', { id: 5 });
		expect(platform.published.map(p => p.data)).toEqual([1, 2, 3, 14, { id: 5 }]);
	});

	it('restores declared coalescing for cached projected factories and reads original keys', () => {
		const platform = mockPlatform();
		platform.relayCoalesced = vi.fn(() => true);
		const feed = live.stream((_ctx, id) => 'q:' + id, () => [], { transform: v => v.id, coalesceBy: v => v.key });
		__register('mod/rows', feed);
		_prepareHmr();
		__register('mod/rows', feed);
		_getCtxHelpers(platform).publish('q:1', 'set', { key: 'a', id: 7 });
		expect(platform.relayCoalesced).toHaveBeenCalledExactlyOnceWith('q:1', 'set', 7, 'a');
	});

	it('rechecks the current projection owner when replacing a non-replaying factory', () => {
		const platform = mockPlatform();
		platform.replay = { publish: vi.fn() };
		_activateDerived(platform);
		const name = (_ctx, id) => 'room:' + id;
		__register('mod/rows', live.stream(name, () => []));
		_prepareHmr();
		__register('mod/rows', live.stream(name, () => [], { transform: value => value.id, replay: true }));
		publish('room:x', 'set', { id: 1 });
		expect(platform.replay.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'room:x', 'set', 1);
	});

	it('evaluates a pure selector once per logical name across projection and replay routing', () => {
		const platform = mockPlatform();
		platform.replay = { publish: vi.fn() };
		_activateDerived(platform);
		const transformTopic = vi.fn(topic => topic.startsWith('rows:'));
		live.stream(ctx => ctx.user.name, () => [], { transformTopic, transform: v => v.id, replay: true });
		publish('temperature', 'set', { id: 1 });
		expect(transformTopic).toHaveBeenCalledTimes(1);
		expect(platform.replay.publish).not.toHaveBeenCalled();
	});

	it('replaces an old literal with a replaying factory, including single arguments with separators', () => {
		live.stream('rows:one', () => []);
		_prepareHmr();
		live.stream((_ctx, id) => 'rows:' + id, () => [], { transform: row => row.id, replay: true });
		const platform = mockPlatform();
		platform.replay = { publish: vi.fn() };
		_activateDerived(platform);
		for (const name of ['rows:one', 'rows:org:one', 'rows:org/one']) {
			publish(name, 'set', { id: 7, secret: true });
			expect(platform.replay.publish).toHaveBeenLastCalledWith(expect.anything(), name, 'set', 7);
		}
	});

	it('projects and redacts cron, derived and aggregate output exactly once', async () => {
		holdCronClock();
		const platform = mockPlatform();
		const transform = vi.fn(value => ({ id: value.n, extra: value.secret }));
		const outputs = ['cron/out', 'derived/out', 'rollup', 'window:total'];
		for (const topic of outputs) live.stream(topic, () => [], { transform, piiRedact: { fields: { extra: 'omit' } } });
		__registerDerived('derived/out', live.derived(['input'], () => ({ n: 2, secret: 'wide' })));
		const reducers = { n: { init: () => 0, reduce: n => n + 3 }, secret: { init: () => '', reduce: () => 'wide' } };
		__registerAggregate('agg/out', live.aggregate('input', reducers, { topic: 'rollup' }));
		__registerAggregate('win/out', live.aggregate('input', reducers, { topic: 'window', windows: { total: { type: 'lifetime' } } }));
		_activateDerived(platform);
		setCronPlatform(platform);
		__registerCron('tick/out', live.cron('* * * * *', 'cron/out', () => ({ n: 1, secret: 'wide' })));
		await _tickCron();
		platform.publish('input', 'set', {});
		await vi.waitFor(() => {
			const delivered = outputs.map(topic => platform.published.find(p => p.topic === topic)?.data);
			expect(delivered).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 3 }]);
		});
		expect(transform).toHaveBeenCalledTimes(4);
	});
});
