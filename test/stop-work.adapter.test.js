import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	__directCall, __register, __registerDerived, __registerEffect, __registerWebhookOut,
	__registerAggregate, _prepareHmr, _resetLifecycle, _resetReplayRouting, live, onShutdown, publish, realtime, setOperationalEventSink
} from '../src/server.js';
import { _getCtxHelpers } from '../src/server/ctx.js';
import { _carriesLock } from '../src/server/lock-signal.js';
import { getRuntimeEnv, resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { _debounces, _throttles } from '../src/server/publish-helpers.js';

let hooks, server, platform, frames, unfinished;

beforeEach(async () => {
	_prepareHmr();
	_resetLifecycle();
	_resetReplayRouting();
	unfinished = [];
	setOperationalEventSink((record) => {
		if (record.event === 'shutdown.work.unfinished') unfinished.push(record.attributes);
	});
	hooks = realtime();
	server = await createTestServer({ handler: hooks });
	platform = server.platform;
	frames = [];
	const send = platform.publish;
	platform.publish = (topic, event, data, options) => {
		frames.push([topic, data]);
		return send(topic, event, data, options);
	};
});
afterEach(async () => {
	delete globalThis.__uws_dev_platform;
	setOperationalEventSink(null);
	_prepareHmr();
	await server.close();
	_resetLifecycle();
});

const stop = (options) => hooks.shutdown({ platform, ...options });
const effect = (name, topics, fn, options) => __registerEffect('m/' + name, live.effect(topics, fn, options));
/** Run `fn(ctx)` as a call that is over when this resolves. */
async function call(fn) {
	__register('m/call', live.public(live(fn)));
	await __directCall('m/call', [], platform);
}
/** A context that outlives its call, as an effect or a close hook uses one. */
async function context() {
	let kept;
	await call((ctx) => { kept = ctx; });
	return kept;
}
/** Deliver an event from another server every 5 ms while `fn` runs. */
async function relaying(topic, fn) {
	const timer = setInterval(() => platform.deliverReceived(topic, 'created', {}), 5);
	try { return await fn(); }
	finally { clearInterval(timer); }
}
/** Publish `topic` under a lock and hold it until the watchers have run. Resolves with those that carried the lock. */
async function underLock(topic, watchers) {
	const seen = {};
	const note = (key, value) => { seen[key] = _carriesLock(); return value; };
	watchers(note);
	const keys = await live.lock('order', async () => {
		publish(topic, 'set', 1);
		await expect.poll(() => Object.keys(seen).length).toBe(2);
		expect(_carriesLock()).toBe(true);
		return Object.keys(seen);
	})({});
	return keys.filter((key) => seen[key]);
}
const data = (topic) => frames.filter((frame) => frame[0] === topic).map((frame) => frame[1]);

describe('a graceful stop', () => {
	it('lets running and waiting effect calls finish before the first teardown handler', async () => {
		let sent = 0, atTeardown;
		onShutdown(() => { atTeardown = sent; });
		effect('mail', ['orders'], async () => { await sleep(100); sent++; });
		effect('slow', ['orders'], async () => { await sleep(5); sent++; }, { maxConcurrent: 1 });
		for (let i = 0; i < 20; i++) platform.publish('orders', 'created', { i });
		expect(await stop()).toMatchObject({ drained: true, timedOut: false, remaining: 0 });
		expect(atTeardown).toBe(40);
	});

	it('starts debounced effects and waits for calls that effects cause', async () => {
		const ran = [];
		effect('first', ['orders'], (_event, _data, p) => { ran.push('first'); p.publish('second', 'x', {}); });
		effect('second', ['second'], async () => { await sleep(20); ran.push('second'); publish('third', 'x', {}); });
		effect('third', ['third'], () => { ran.push('third'); publish('fourth', 'x', {}); }, { debounce: 60000 });
		effect('fourth', ['fourth'], async () => { await sleep(20); ran.push('fourth'); });
		effect('quiet', ['orders'], (_event, data) => { ran.push('quiet ' + data); }, { debounce: 60000 });
		platform.publish('orders', 'created', 1);
		platform.publish('orders', 'created', 2);
		expect(await stop()).toMatchObject({ drained: true, remaining: 0 });
		expect(ran.toSorted()).toEqual(['first', 'first', 'fourth', 'quiet 2', 'second', 'second', 'third']);
	});

	it('waits for what a published batch of a synchronous effect causes', async () => {
		let last = 0;
		const helpers = _getCtxHelpers(platform);
		effect('sync', ['orders'], () => { helpers.publish('late', 'x', {}); });
		effect('late', ['late'], async () => { await sleep(30); last++; });
		platform.publish('orders', 'created', {});
		await stop();
		expect(last).toBe(1);
	});

	it('sends each held value once and starts its effects', async () => {
		const seen = [];
		effect('feed', ['feed', 'cursor'], async (_event, data) => { await sleep(10); seen.push(data.n); });
		await call((ctx) => {
			for (const n of [1, 2, 3]) ctx.publishDebounced('feed', 'set', { n }, 60000);
			for (const n of [11, 12, 13]) ctx.publishThrottled('cursor', 'set', { n }, 60000);
			ctx.publishThrottled('idle', 'set', { n: 21 }, 60000);
		});
		await stop();
		expect(frames.map(([topic, data]) => topic + data.n)).toEqual(['cursor11', 'idle21', 'cursor13', 'feed3']);
		expect(seen.toSorted((a, b) => a - b)).toEqual([3, 11, 13]);
		expect([_throttles.size, _debounces.size]).toEqual([0, 0]);
	});

	it('names what is left when drainMs ends', async () => {
		onShutdown(() => {}, { drainMs: 80 });
		effect('stuck', ['orders'], () => new Promise(() => {}), { maxConcurrent: 2 });
		effect('fine', ['orders'], async () => { await sleep(5); });
		for (let i = 0; i < 3; i++) platform.publish('orders', 'created', {});
		const drain = await stop();
		expect(drain).toMatchObject({ drained: false, timedOut: true, remaining: 3 });
		expect(drain.elapsedMs).toBeLessThan(1000);
		expect(unfinished).toEqual([{ kind: 'effect', path: 'm/stuck', calls: 3 }]);
	});

	it('does not wait for a call past its timeoutMs, also when it passes it during the stop', async () => {
		effect('stuck', ['orders'], () => new Promise(() => {}), { timeoutMs: 300 });
		platform.publish('orders', 'created', {});
		await sleep(600);
		let drain = stop();
		expect(await drain).toMatchObject({ drained: true, remaining: 0 });
		expect((await drain).elapsedMs).toBeLessThan(200);
		_resetLifecycle();
		platform.publish('orders', 'created', {});
		drain = await stop();
		expect(drain).toMatchObject({ drained: true, remaining: 0 });
		expect(drain.elapsedMs).toBeLessThan(1200);
	});

	it('ignores events that other servers send meanwhile', async () => {
		let started = 0;
		effect('mail', ['orders'], async () => { started++; await sleep(60); });
		effect('later', ['orders'], () => {}, { debounce: 10 });
		platform.publish('orders', 'created', {});
		await sleep(5);
		const relay = setInterval(() => platform.deliverReceived('orders', 'created', {}), 5);
		try {
			const drain = await stop();
			expect(drain).toMatchObject({ drained: true, remaining: 0 });
			expect(drain.elapsedMs).toBeLessThan(400);
			expect(started).toBeGreaterThan(1);
		} finally {
			clearInterval(relay);
		}
	});

	it('ends at once without pending work', async () => {
		effect('mail', ['orders'], async () => {});
		platform.publish('orders', 'created', {});
		await sleep(5);
		expect((await stop()).elapsedMs).toBeLessThan(20);
	});

	it('sends held values but waits for nothing with drainMs 0', async () => {
		onShutdown(() => {}, { drainMs: 0 });
		effect('mail', ['feed', 'orders'], () => sleep(200));
		effect('quiet', ['orders'], () => {}, { debounce: 60000 });
		platform.publish('orders', 'created', {});
		await call((ctx) => ctx.publishDebounced('feed', 'set', 1, 60000));
		const drain = await stop();
		expect(frames).toContainEqual(['feed', 1]);
		expect(drain).toMatchObject({ timedOut: true, remaining: 3 });
		expect(drain.elapsedMs).toBeLessThan(50);
	});

	it('finishes a debounced recompute that only this server publishes', async () => {
		let running = 0;
		__registerDerived('totals', live.derived(['orders'], async () => { await sleep(20); return 7; }, { debounce: 60000, leaderOnly: true }));
		__registerDerived('local', live.derived(['orders'], () => ++running, { debounce: 60000 }));
		platform.publish('orders', 'created', {});
		await stop();
		expect(frames).toContainEqual(['totals', 7]);
		expect(running).toBe(0);
	});

	it('ends although an effect keeps a debounce going', async () => {
		let runs = 0;
		effect('loop', ['loop'], (_event, _data, p) => { runs++; p.publish('loop', 'x', {}); }, { debounce: 5 });
		platform.publish('loop', 'x', {});
		expect((await stop()).elapsedMs).toBeLessThan(1000);
		expect(runs).toBeLessThan(12);
	});

	it('waits for outbound webhooks', async () => {
		let posts = 0;
		const target = http.createServer((_req, res) => { setTimeout(() => { posts++; res.end('ok'); }, 50); });
		await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
		try {
			__registerWebhookOut('m/hook', live.webhooks.outbound(['orders'], {
				url: `http://127.0.0.1:${target.address().port}/`, urlMode: 'off', maxConcurrent: 1
			}));
			for (let i = 0; i < 3; i++) platform.publish('orders', 'created', { i });
			expect(await stop()).toMatchObject({ drained: true, remaining: 0 });
			expect(posts).toBe(3);
		} finally {
			target.closeAllConnections();
			target.close();
		}
	});

	it('keeps the lock of a publisher away from the watchers that wait for quiet', async () => {
		expect(await underLock('orders', (note) => {
			effect('quiet', ['orders'], () => { note('effect'); }, { debounce: 5 });
			__registerDerived('totals', live.derived(['orders'], () => note('derived', 1), { debounce: 5 }));
		})).toEqual([]);
	});

	it('sends a value that is held while another call uses up drainMs', async () => {
		const ctx = await context();
		onShutdown(() => {}, { drainMs: 200 });
		effect('stuck', ['orders'], () => new Promise(() => {}));
		effect('good', ['orders'], async () => { await sleep(30); ctx.publishDebounced('summary', 'set', 'last', 1000); });
		effect('after', ['summary'], () => new Promise(() => {}));
		platform.publish('orders', 'created', {});
		expect(await stop()).toMatchObject({ remaining: 2 });
		expect(data('summary')).toEqual(['last']);
		expect(_debounces.size).toBe(0);
	});

	it('sends what effects of other servers\' events hold, and does not wait for what that causes', async () => {
		const ctx = await context();
		effect('mail', ['orders'], async () => { await sleep(60); });
		effect('board', ['orders'], () => {
			ctx.publishThrottled('board', 'set', 1, 20);
			ctx.publishDebounced('quiet', 'set', 1, 60000);
		});
		effect('after', ['board'], async () => { await sleep(300); });
		platform.publish('orders', 'created', {});
		await sleep(5);
		const drain = await relaying('orders', () => stop());
		// The events before the stop count, and with them one call of 300 ms.
		expect(drain).toMatchObject({ drained: true, remaining: 0 });
		expect(drain.elapsedMs).toBeLessThan(900);
		expect(data('quiet')).toContain(1);
		expect([_throttles.size, _debounces.size]).toEqual([0, 0]);
	});

	it('does not wait for a value that only events of other servers hold', async () => {
		const ctx = await context();
		effect('mail', ['orders'], async () => { await sleep(60); });
		effect('board', ['other'], () => { ctx.publishThrottled('board', 'set', 1, 20); });
		effect('after', ['board'], async () => { await sleep(500); });
		platform.publish('orders', 'created', {});
		const drain = await relaying('other', () => stop());
		expect(drain).toMatchObject({ drained: true, remaining: 0 });
		expect(drain.elapsedMs).toBeLessThan(400);
	});

	it.each([['publishThrottled', [1, 2]], ['publishDebounced', [2]]])('waits for what a value held by %s causes when an event of another server replaces it', async (helper, expected) => {
		const ctx = await context();
		const seen = [];
		effect('first', ['orders'], async () => {
			await sleep(2);
			ctx[helper]('late', 'set', 1, 60000);
			ctx[helper]('late', 'set', 1, 60000);
			await sleep(40);
		});
		effect('other', ['other'], () => { ctx[helper]('late', 'set', 2, 60000); });
		effect('after', ['late'], async (_event, value) => { await sleep(30); seen.push(value); });
		platform.publish('orders', 'created', {});
		const stopped = stop();
		await sleep(20);
		platform.deliverReceived('other', 'created', {});
		expect(await stopped).toMatchObject({ drained: true, remaining: 0 });
		expect(seen).toEqual(expected);
	});

	it('tells later values of a throttled key from the one it waited for', async () => {
		const ctx = await context();
		effect('first', ['orders'], async () => {
			await sleep(2);
			ctx.publishThrottled('board', 'set', 'own', 60);
			ctx.publishThrottled('board', 'set', 'own', 60);
			await sleep(250);
		});
		effect('other', ['other'], () => { ctx.publishThrottled('board', 'set', 'theirs', 60); });
		effect('after', ['board'], async (_event, value) => { if (value === 'theirs') await sleep(1000); });
		platform.publish('orders', 'created', {});
		const stopped = stop();
		await expect.poll(() => data('board'), { interval: 5 }).toEqual(['own', 'own']);
		const drain = await relaying('other', () => stopped);
		expect(data('board')).toContain('theirs');
		expect(drain).toMatchObject({ drained: true, remaining: 0 });
		expect(drain.elapsedMs).toBeLessThan(800);
	});

	describe('with a replay buffer that answers later', () => {
		let answerMs;
		beforeEach(() => {
			answerMs = 20;
			platform.replay = {
				async since() { return []; },
				async read() { return { entries: [] }; },
				async publish(target, topic, event, value) {
					await sleep(answerMs);
					target.publish(topic, event, value);
					return { outcome: 'committed', persisted: true, broadcasted: true };
				}
			};
			live.stream('kept', async () => [], { replay: true });
			live.stream('unwatched', async () => [], { replay: true });
		});

		it('keeps the lock of a publisher away from the calls they cause', async () => {
			expect(await underLock('kept', (note) => {
				effect('kept', ['kept'], () => { note('effect'); });
				__registerDerived('totals', live.derived(['kept'], () => note('derived', 1)));
			})).toEqual([]);
		});

		it('waits for its writes and for the calls they cause', async () => {
			answerMs = 80;
			let ran = 0;
			effect('kept', ['kept'], async () => { await sleep(30); ran++; publish('unwatched', 'set', ran); });
			effect('first', ['orders'], async () => { await sleep(10); publish('kept', 'set', 1); });
			platform.publish('orders', 'created', {});
			publish('kept', 'set', 0);
			expect(await stop()).toMatchObject({ drained: true, remaining: 0 });
			expect(ran).toBe(2);
			expect(data('unwatched')).toEqual([1, 2]);
		});

		it('ends although an effect publishes in a loop', async () => {
			answerMs = 5;
			let runs = 0;
			effect('loop', ['kept'], () => { runs++; publish('kept', 'set', runs); });
			publish('kept', 'set', 0);
			// Longer than any chain that is cut.
			await expect.poll(() => runs).toBeGreaterThan(12);
			const before = runs;
			expect((await stop()).elapsedMs).toBeLessThan(1000);
			expect(runs - before).toBeLessThan(12);
		});

		it('cuts a loop of an effect that still runs when the buffer answers', async () => {
			answerMs = 2;
			let runs = 0;
			effect('loop', ['kept'], async () => {
				if (++runs > 40) return;
				publish('kept', 'set', runs);
				await sleep(60);
			});
			publish('kept', 'set', 0);
			await sleep(400);
			expect(runs).toBe(9);
		});

		it('cuts a loop through two replay topics while the effect still runs', async () => {
			answerMs = 2;
			let runs = 0;
			live.stream('back', async () => [], { replay: true });
			__registerAggregate('m/back', live.aggregate('kept', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'back', replay: true }), 'back');
			effect('loop', ['back'], async () => {
				if (++runs > 40) return;
				publish('kept', 'set', runs);
				await sleep(100);
			});
			publish('kept', 'set', 0);
			await sleep(600);
			expect(runs).toBeLessThan(10);
			expect(runs).toBeGreaterThan(2);
		});

		const receipt = { outcome: 'committed', persisted: true, broadcasted: true };
		it.each([
			['has answered at once', () => receipt],
			['has answered later', () => sleep(1).then(() => receipt)],
			['has thrown', () => { throw new Error('buffer'); }]
		])('counts what the buffer publishes after it %s while the caller runs', async (_when, answer) => {
			platform.replay.publish = (target, topic, event, value) => {
				setTimeout(() => target.publish(topic, event, value), 5);
				return answer();
			};
			let runs = 0, holdMs = 60;
			const write = () => { try { publish('kept', 'set', runs); } catch { /* The buffer has thrown. */ } };
			effect('loop', ['kept'], async () => {
				if (++runs >= 20) return;
				write();
				if (holdMs > 0) await sleep(holdMs);
			});
			write();
			await sleep(400);
			expect(runs).toBe(9);
			// Once the caller is over, the late event starts a chain of its own.
			runs = holdMs = 0;
			write();
			await expect.poll(() => runs, { timeout: 3000 }).toBe(20);
		});

		it('does not wait for the writes of other servers\' events', async () => {
			answerMs = 60;
			effect('mail', ['orders'], async () => { await sleep(30); });
			effect('board', ['other'], () => { publish('kept', 'set', 1); });
			platform.publish('orders', 'created', {});
			const drain = await relaying('other', () => stop());
			expect(drain).toMatchObject({ drained: true, remaining: 0 });
			expect(drain.elapsedMs).toBeLessThan(400);
			await sleep(80);
		});

		it('does not wait for a timer that the buffer has left behind', async () => {
			let timer;
			const { replay } = platform;
			const write = replay.publish;
			replay.publish = (...args) => { timer ??= setInterval(() => platform.publish('tick', 'x', {}), 5); return write(...args); };
			effect('kept', ['kept'], () => {});
			effect('tick', ['tick'], async () => { await sleep(40); });
			effect('mail', ['orders'], async () => { await sleep(60); });
			platform.publish('orders', 'created', {});
			publish('kept', 'set', 1);
			try {
				const drain = await stop();
				expect(drain).toMatchObject({ drained: true, remaining: 0 });
				expect(drain.elapsedMs).toBeLessThan(400);
			} finally {
				clearInterval(timer);
			}
		});

		it('reports writes that are never answered', async () => {
			onShutdown(() => {}, { drainMs: 60 });
			const answers = [];
			platform.replay.publish = () => new Promise((resolve) => { answers.push(resolve); });
			publish('unwatched', 'set', 1);
			publish('unwatched', 'set', 2);
			expect(await stop()).toMatchObject({ timedOut: true, remaining: 2 });
			expect(unfinished).toEqual([{ kind: 'replay', calls: 2 }]);
			// One this old says nothing about the buffer any more.
			_resetLifecycle();
			const { clock } = getRuntimeEnv();
			setRuntimeEnv({ clock: { monotonic: () => clock.monotonic() + 30001 } });
			try { expect(await stop()).toMatchObject({ drained: true, remaining: 0 }); }
			finally { resetRuntimeEnv(); }
			for (const answer of answers) answer({ outcome: 'committed', persisted: true, broadcasted: true });
		});
	});

	it('publishes a derived result it waited for although other servers\' events follow', async () => {
		let runs = 0;
		__registerDerived('totals', live.derived(['orders'], async () => { const run = ++runs; await sleep(40); return run; }, { leaderOnly: true }));
		platform.publish('orders', 'created', {});
		const drain = await relaying('orders', () => stop());
		expect(drain).toMatchObject({ drained: true, remaining: 0 });
		expect(drain.elapsedMs).toBeLessThan(400);
		expect(data('totals')[0]).toBe(1);
	});

	it('sends what a close hook holds between the two steps of a stop', async () => {
		const ctx = await context();
		const seen = [];
		onShutdown(() => { seen.push(...data('presence')); });
		await stop({ deferDispose: true });
		ctx.publishDebounced('presence', 'set', 'left', 1000);
		await hooks.dispose({ platform });
		expect(seen).toEqual(['left']);
		expect(_debounces.size).toBe(0);
	});

	it('waits for what a batch of a call that starts during the stop causes', async () => {
		let last = 0;
		const helpers = _getCtxHelpers(platform);
		effect('first', ['orders'], async (_event, _data, p) => { await sleep(10); p.publish('second', 'x', {}); });
		effect('second', ['second'], () => { helpers.publish('late', 'x', {}); });
		effect('late', ['late'], async () => { await sleep(30); last++; });
		platform.publish('orders', 'created', {});
		await stop();
		expect(last).toBe(1);
	});

	it('starts held work at once when an event of another server joins it', async () => {
		const seen = [];
		effect('first', ['orders'], async (_event, _data, p) => { await sleep(2); p.publish('held', 'x', 1); await sleep(40); });
		effect('held', ['held'], (_event, value) => { seen.push(value); }, { debounce: 60000 });
		__registerDerived('totals', live.derived(['held'], () => 7, { debounce: 60000, leaderOnly: true }));
		platform.publish('orders', 'created', {});
		const stopped = stop();
		await sleep(20);
		platform.deliverReceived('held', 'x', 2);
		expect(await stopped).toMatchObject({ drained: true, remaining: 0 });
		expect(seen).toEqual([2]);
		expect(data('totals')).toEqual([7]);
	});

	it('starts held work at once when a call it waits for joins an event of another server', async () => {
		const seen = [];
		effect('first', ['orders'], async (_event, _data, p) => { await sleep(30); p.publish('held', 'x', 2); await sleep(30); });
		effect('held', ['held'], (_event, value) => { seen.push(value); }, { debounce: 60000 });
		__registerDerived('totals', live.derived(['held'], () => 7, { debounce: 60000, leaderOnly: true }));
		platform.publish('orders', 'created', {});
		const stopped = stop();
		await sleep(10);
		platform.deliverReceived('held', 'x', 1);
		expect(await stopped).toMatchObject({ drained: true, remaining: 0 });
		expect(seen).toEqual([2]);
		expect(data('totals')).toEqual([7]);
	});

	it('finishes a debounced result that an effect here watches', async () => {
		const seen = [];
		__registerDerived('local', live.derived(['orders'], () => 7, { debounce: 60000 }));
		effect('watch', ['local'], async (_event, value) => { await sleep(10); seen.push(value); });
		platform.publish('orders', 'created', {});
		await stop();
		expect(seen).toEqual([7]);
	});

	it('publishes debounced aggregates that only this server publishes', async () => {
		const count = { n: { init: () => 0, reduce: (n) => n + 1, combine: (...parts) => parts.reduce((a, b) => a + b, 0) } };
		const sliding = { type: 'sliding', durationMs: 60000, slideMs: 10000 };
		const add = (topic, options) => __registerAggregate('m/' + topic, live.aggregate('orders', count, { topic, debounce: 60000, ...options }), topic);
		add('plain', { leaderOnly: true });
		add('windowed', { leaderOnly: true, windows: { m: sliding } });
		add('everywhere', {});
		platform.publish('orders', 'created', {});
		await stop();
		expect(frames.filter(([, value]) => value?.n === 1).map(([topic]) => topic).toSorted()).toEqual(['plain', 'windowed:m']);
	});

	it('does not wait for a timer that a finished call has left behind', async () => {
		let timer;
		effect('first', ['orders'], async (_event, _data, p) => { await sleep(5); timer = setInterval(() => p.publish('tick', 'x', {}), 5); });
		effect('tick', ['tick'], async () => { await sleep(40); });
		effect('mail', ['orders'], async () => { await sleep(60); });
		platform.publish('orders', 'created', {});
		try {
			const drain = await stop();
			expect(drain).toMatchObject({ drained: true, remaining: 0 });
			expect(drain.elapsedMs).toBeLessThan(400);
		} finally {
			clearInterval(timer);
		}
	});

	it('does not wait for a waiting call that a newer one replaced', async () => {
		const seen = [];
		effect('latest', ['orders'], async (_event, value) => { await sleep(20); seen.push(value); }, { maxConcurrent: 1, maxQueued: 1, overflow: 'coalesce' });
		for (const n of [1, 2]) platform.publish('orders', 'created', n);
		const stopped = stop();
		await sleep(5);
		platform.deliverReceived('orders', 'created', 3);
		expect(await stopped).toMatchObject({ drained: true, remaining: 0 });
		expect((await stopped).elapsedMs).toBeLessThan(1000);
	});

	it('ends although an effect publishes in a loop through publishDebounced', async () => {
		const ctx = await context();
		let runs = 0;
		effect('loop', ['loop'], async () => { runs++; await sleep(2); ctx.publishDebounced('loop', 'x', {}, 60000); });
		platform.publish('loop', 'x', {});
		expect((await stop()).elapsedMs).toBeLessThan(1500);
		expect(runs).toBeLessThan(13);
	});

	it('shares one budget between handlers and what they leave behind', async () => {
		onShutdown(() => {}, { drainMs: 200 });
		effect('stuck', ['orders'], () => new Promise(() => {}));
		__register('m/hang', live.public(live(() => new Promise(() => {}))));
		void __directCall('m/hang', [], platform);
		platform.publish('orders', 'created', {});
		await sleep(5);
		const drain = await stop();
		expect(drain).toMatchObject({ drained: false, timedOut: true, remaining: 2 });
		expect(drain.elapsedMs).toBeLessThan(350);
	});

	it('does not hold up a development reload', async () => {
		effect('mail', ['orders'], () => sleep(500));
		platform.publish('orders', 'created', {});
		globalThis.__uws_dev_platform = platform;
		const started = performance.now();
		await stop();
		expect(performance.now() - started).toBeLessThan(200);
	});
});
