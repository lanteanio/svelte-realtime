import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, unsubscribe, close, __register, _prepareHmr, _resetMiddleware, configureCron, _tickCron, setOperationalEventSink } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

let env, peer;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(() => {
	env = createTestEnv();
	peer = env.connect({ id: 'observer' });
});
afterEach(() => { peer?.disconnect(); env?.cleanup(); _resetMiddleware(); _prepareHmr(); });

function lifecycle() {
	return {
		onSubscribe: vi.fn(),
		onUnsubscribe: vi.fn()
	};
}

describe('aggregate and derived observer lifecycle', () => {
	it.each(['window', 'static', 'dynamic'])('tracks local %s demand on a nonleader replica', async kind => {
		const leader = vi.fn(() => false);
		configureCron({ leader, bus: { wrap: platform => platform } });
		try {
			await _tickCron();
			expect(leader).toHaveReturnedWith(false);
			const hooks = lifecycle();
			if (kind === 'window') {
				const aggregate = live.aggregate('source', {
					count: { init: () => 0, reduce: n => n + 1 }
				}, { topic: 'stats:views', windows: { all: { type: 'lifetime' } }, ...hooks });
				env.register('stats', { aggregate });
				__register('stats/view', aggregate.__windowStreams.all);
			} else {
				const sources = kind === 'static' ? ['source'] : () => ['source'];
				env.register('stats', { view: live.derived(sources, () => true, hooks) });
			}
			const other = env.connect({ id: 'other' });
			await peer.subscribe('stats/view').waitFor(() => true);
			await other.subscribe('stats/view').waitFor(() => true);
			expect(hooks.onSubscribe).toHaveBeenCalledTimes(2);
			const [[first, topic], [second, secondTopic]] = hooks.onSubscribe.mock.calls;
			expect(first.ws).not.toBe(second.ws);
			expect(topic).toBeTruthy();
			if (kind === 'window') expect(topic).toBe('stats:views:all');
			unsubscribe(first.ws, topic, { platform: env.platform });
			peer.disconnect();
			await flush();
			expect(hooks.onUnsubscribe).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ ws: first.ws }), topic, topic === secondTopic ? 1 : 0);
			other.disconnect();
			await flush();
			expect(hooks.onUnsubscribe).toHaveBeenCalledTimes(2);
			expect(hooks.onUnsubscribe).toHaveBeenLastCalledWith(expect.objectContaining({ ws: second.ws }), secondTopic, 0);
		} finally { configureCron({ leader: null, bus: null }); }
	});

	it('releases just the duplicate observer when a later call changes registration', async () => {
		const hooks = lifecycle();
		env.register('stats', {
			view: live.derived(['source'], () => true, hooks),
			reload: live(() => { __register('stats/new', live(() => 1)); })
		});
		await peer.subscribe('stats/view').waitFor(() => true);
		const [[ctx, topic]] = hooks.onSubscribe.mock.calls;
		const reply = Promise.withResolvers();
		peer.onMessage(frame => { if (frame.event === '__batch') reply.resolve(frame.data.batch); });
		peer.sendRaw(new TextEncoder().encode(JSON.stringify({ batch: [
			{ id: 'a', rpc: 'stats/view', stream: true, args: [] },
			{ id: 'b', rpc: 'stats/reload', args: [] }
		], sequential: true })).buffer);
		expect((await reply.promise)[0]).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		await flush();
		expect(hooks.onSubscribe).toHaveBeenCalledTimes(2);
		expect(hooks.onUnsubscribe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ws: ctx.ws }), topic, 0);
		peer.disconnect();
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledTimes(2);
	});

	it('reports observer errors while still attaching and releasing the subscription', async () => {
		const events = [];
		setOperationalEventSink(record => { if (record.event === 'stream.observer.failed') events.push(record); });
		try {
			env.register('stats', { view: live.derived(['source'], () => true, {
				onSubscribe() { throw new Error('private observer'); },
				async onUnsubscribe() { throw new Error('private teardown'); }
			}) });
			await peer.subscribe('stats/view').waitFor(() => true);
			peer.disconnect();
			await flush();
			expect(events.map(e => e.attributes.hook)).toEqual(['onSubscribe', 'onUnsubscribe']);
			expect(JSON.stringify(events)).not.toContain('private');
		} finally { setOperationalEventSink(null); }
	});

	it('fires single-state aggregate hooks after attach and once at close', async () => {
		const hooks = lifecycle();
		env.register('stats', { single: live.aggregate('events', {
			count: { init: () => 0, reduce: value => value + 1 }
		}, { topic: 'stats:single', ...hooks }) });
		const stream = peer.subscribe('stats/single');
		await stream.waitFor(() => true);
		const observer = expect.objectContaining({ user: expect.objectContaining({ id: 'observer' }) });
		expect(hooks.onSubscribe).toHaveBeenCalledExactlyOnceWith(observer, 'stats:single');
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
		peer.disconnect();
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledExactlyOnceWith(observer, 'stats:single', 0);
	});

	it('fires per-window hooks on the resolved output topic', async () => {
		const hooks = lifecycle();
		const aggregate = live.aggregate('events', {
			count: { init: () => 0, reduce: value => value + 1 }
		}, { topic: 'stats:trending', windows: { last10min: { type: 'lifetime' } }, ...hooks });
		env.register('stats', { trending: aggregate });
		__register('stats/last10min', aggregate.__windowStreams.last10min);
		const stream = peer.subscribe('stats/last10min');
		await stream.waitFor(() => true);
		expect(hooks.onSubscribe).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'stats:trending:last10min');
		peer.disconnect();
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'stats:trending:last10min', 0);
	});

	it.each(['static', 'dynamic', 'aggregate'])('supports release-only observer declarations (%s)', async kind => {
		const onUnsubscribe = vi.fn();
		if (kind === 'aggregate') {
			env.register('stats', { out: live.aggregate('events', { count: { init: () => 0 } }, { topic: 'stats:out', onUnsubscribe }) });
		} else {
			const derived = kind === 'dynamic'
				? live.derived(() => ['source'], () => true, { onUnsubscribe })
				: live.derived(['source'], () => true, { onUnsubscribe });
			env.register('stats', { derived });
		}
		await peer.subscribe(kind === 'aggregate' ? 'stats/out' : 'stats/derived').waitFor(() => true);
		peer.disconnect();
		await flush();
		expect(onUnsubscribe).toHaveBeenCalledTimes(1);
	});

	it.each([false, true])('composes static and dynamic derived lifecycle with internal activation (dynamic: %s)', async dynamic => {
		const hooks = lifecycle();
		const derived = dynamic
			? live.derived(() => ['source'], () => ({ ready: true }), hooks)
			: live.derived(['source'], () => ({ ready: true }), hooks);
		env.register('stats', { derived });
		const stream = peer.subscribe('stats/derived');
		await stream.waitFor(() => true);
		expect(hooks.onSubscribe).toHaveBeenCalledTimes(1);
		const topic = hooks.onSubscribe.mock.calls[0][1];
		const ws = hooks.onSubscribe.mock.calls[0][0].ws;
		unsubscribe(ws, topic, { platform: env.platform });
		unsubscribe(ws, topic, { platform: env.platform });
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledExactlyOnceWith(expect.anything(), topic, 0);
		peer.reconnect();
		await peer.subscribe('stats/derived').waitFor(() => true);
		expect(hooks.onSubscribe).toHaveBeenCalledTimes(2);
		peer.disconnect();
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledTimes(2);
	});

	it('does not announce a failed initial load as an observer', async () => {
		const hooks = lifecycle();
		env.register('stats', { derived: live.derived(['source'], () => { throw new Error('load failed'); }, hooks) });
		const stream = peer.subscribe('stats/derived');
		await vi.waitFor(() => expect(stream.error).not.toBeNull());
		expect(hooks.onSubscribe).not.toHaveBeenCalled();
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
	});

	it('does not announce a middleware-denied attach', async () => {
		const hooks = lifecycle();
		live.middleware(async (_ctx, next) => {
			await next();
			return { ok: false, code: 'FORBIDDEN', error: 'Access denied' };
		});
		env.register('stats', { derived: live.derived(['source'], () => true, hooks) });
		const stream = peer.subscribe('stats/derived');
		await vi.waitFor(() => expect(stream.error).not.toBeNull());
		expect(hooks.onSubscribe).not.toHaveBeenCalled();
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
	});

	it('does not announce success after disconnecting during the initial load', async () => {
		const hooks = lifecycle();
		let release, socket;
		env.register('stats', { derived: live.derived(['source'], ctx => {
			socket = ctx.ws;
			return new Promise(resolve => { release = resolve; });
		}, hooks) });
		peer.subscribe('stats/derived');
		await flush();
		close(socket, { platform: env.platform });
		release(true);
		await flush();
		expect(hooks.onSubscribe).not.toHaveBeenCalled();
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
	});

	it.each([false, true])('preserves public hooks through stream wrappers (dynamic: %s)', async dynamic => {
		const hooks = lifecycle();
		const derived = dynamic
			? live.gate(() => true, live.derived(() => ['source'], () => true, hooks))
			: live.gate(() => true, live.derived(['source'], () => true, hooks));
		env.register('stats', { derived });
		await peer.subscribe('stats/derived').waitFor(() => true);
		expect(hooks.onSubscribe).toHaveBeenCalledTimes(1);
		peer.disconnect();
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledTimes(1);
	});

	it('does not announce a gated no-op as an observer', async () => {
		const hooks = lifecycle();
		env.register('stats', { derived: live.gate(() => false, live.derived(['source'], () => true, hooks)) });
		await peer.subscribe('stats/derived').waitFor(() => true);
		expect(hooks.onSubscribe).not.toHaveBeenCalled();
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
	});

	it.each([false, true])('does not release an aggregate observer whose initial load failed (windowed: %s)', async windowed => {
		const hooks = lifecycle();
		const reducers = { count: { compute: () => { throw new Error('compute failed'); } } };
		const aggregate = windowed
			? live.aggregate('events', reducers, { topic: 'stats:out', windows: { last10min: { type: 'lifetime' } }, ...hooks })
			: live.aggregate('events', reducers, { topic: 'stats:out', ...hooks });
		env.register('stats', { out: aggregate });
		if (windowed) __register('stats/last10min', aggregate.__windowStreams.last10min);
		const stream = peer.subscribe(windowed ? 'stats/last10min' : 'stats/out');
		await vi.waitFor(() => expect(stream.error).not.toBeNull());
		expect(hooks.onSubscribe).not.toHaveBeenCalled();
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
	});

	it('pairs a later failed attach independently of an earlier success', async () => {
		const hooks = lifecycle();
		let calls = 0;
		env.register('stats', { derived: live.derived(['source'], () => {
			if (++calls === 2) throw new Error('second load failed');
			return true;
		}, hooks) });
		await peer.subscribe('stats/derived').waitFor(() => true);
		const ws = hooks.onSubscribe.mock.calls[0][0].ws;
		const topic = hooks.onSubscribe.mock.calls[0][1];
		const failed = peer.subscribe('stats/derived');
		await vi.waitFor(() => expect(failed.error).not.toBeNull());
		expect(hooks.onUnsubscribe).not.toHaveBeenCalled();
		close(ws, { platform: env.platform });
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledExactlyOnceWith(expect.anything(), topic, 0);
	});

	it('finishes an asynchronous subscribe before releasing it', async () => {
		const hooks = lifecycle();
		const events = [];
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		hooks.onSubscribe = vi.fn(async () => { events.push('start'); await gate; events.push('end'); });
		hooks.onUnsubscribe = vi.fn(() => { events.push('release'); });
		let ws;
		env.register('stats', { derived: live.derived(['source'], ctx => { ws = ctx.ws; return true; }, hooks) });
		const stream = peer.subscribe('stats/derived');
		await flush();
		close(ws, { platform: env.platform });
		expect(events).toEqual(['start']);
		release();
		await stream.waitFor(() => true);
		await flush();
		expect(events).toEqual(['start', 'end', 'release']);
	});

	it.each(['close', 'unsubscribe'])('does not release a later attach still loading during %s', async ending => {
		const hooks = lifecycle();
		let release, socket;
		let calls = 0;
		env.register('stats', { derived: live.derived(['source'], ctx => {
			socket = ctx.ws;
			if (++calls === 2) return new Promise(resolve => { release = resolve; });
			return true;
		}, hooks) });
		await peer.subscribe('stats/derived').waitFor(() => true);
		const second = peer.subscribe('stats/derived');
		await flush();
		if (ending === 'close') close(socket, { platform: env.platform });
		else unsubscribe(socket, hooks.onSubscribe.mock.calls[0][1], { platform: env.platform });
		release(true);
		await second.waitFor(() => true).catch(() => {});
		await flush();
		expect(hooks.onSubscribe).toHaveBeenCalledTimes(1);
		expect(hooks.onUnsubscribe).toHaveBeenCalledTimes(1);
	});

	it('handles repeated subscriptions and drains each logical attachment once', async () => {
		const hooks = lifecycle();
		env.register('stats', { derived: live.derived(['source'], () => true, hooks) });
		await peer.subscribe('stats/derived').waitFor(() => true);
		await peer.subscribe('stats/derived').waitFor(() => true);
		expect(hooks.onSubscribe).toHaveBeenCalledTimes(2);
		const topic = hooks.onSubscribe.mock.calls[0][1];
		const ws = hooks.onSubscribe.mock.calls[0][0].ws;
		unsubscribe(ws, topic, { platform: env.platform });
		await flush();
		expect(hooks.onUnsubscribe).toHaveBeenCalledTimes(2);
		for (const call of hooks.onUnsubscribe.mock.calls) expect(call[1]).toBe(topic);
	});
});
