import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { _generateRegistry } from '../src/vite/codegen-registry.js';
import {
	live, realtime, publish, configureCron, onShutdown, setOperationalEventSink,
	__register, __registerEffect, __registerWebhookOut, __registerAggregate,
	__registerDerived, __registerFlag, __registerCron, __registerRoomActions,
	_resetAggregates, _prepareHmr, _restoreHmr, _activateDerived, _beginHmrReload, _resetLifecycle, setBus
} from '../src/server.js';
import { _resolveAllLazy } from '../src/server/lazy.js';
import { _carriesLock } from '../src/server/lock-signal.js';
import { _enterInFlight, _exitInFlight, inFlightCount } from '../src/server/lifecycle.js';
import { _getCtxHelpers } from '../src/server/ctx.js';
import { _lazyWatchers, aggregateRegistry } from '../src/server/state.js';
import { holdCronClock } from './helpers/cron-clock.js';

const serverUrl = pathToFileURL(path.resolve('src/server.js')).href;
let server, webhookServer, restoreSink, tempDir;
let serial = 0;

function lazy(loader) {
	return Object.assign(loader, { __lazy: true });
}

function startWebhookReceiver() {
	const received = [];
	const srv = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', chunk => chunks.push(chunk));
		req.on('end', () => {
			received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end('{"ok":true}');
		});
	});
	return new Promise((resolve, reject) => {
		srv.once('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			resolve({ server: srv, url: `http://127.0.0.1:${addr.port}/hook`, received });
		});
	});
}

afterEach(async () => {
	restoreSink?.();
	restoreSink = null;
	configureCron({ leader: null });
	_resetLifecycle();
	_prepareHmr();
	_resetAggregates();
	if (server) {
		await server.close();
		server = null;
	}
	if (webhookServer) {
		await new Promise(resolve => webhookServer.close(resolve));
		webhookServer = null;
	}
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = null;
	}
});

it('generated registry with no cron job loads effect, webhook and aggregate on the first publish before any browser call', async () => {
	const receiver = await startWebhookReceiver();
	webhookServer = receiver.server;

	const id = ++serial;
	const source = `orders_gen_${id}`;
	const aggTopic = `order_stats_gen_${id}`;
	const flagKey = `__rt_gen_test_${id}`;
	globalThis[flagKey] = { effects: [] };

	tempDir = mkdtempSync(path.join(tmpdir(), 'rt-lazy-gen-'));
	const liveDir = path.join(tempDir, 'live');
	const registryFile = path.join(tempDir, 'registry.js');
	const ordersFile = path.join(liveDir, 'orders.js');
	const { mkdirSync } = await import('node:fs');
	mkdirSync(liveDir, { recursive: true });
	writeFileSync(path.join(tempDir, 'package.json'), '{"type":"module"}\n', 'utf8');

	writeFileSync(ordersFile, `
import { live } from ${JSON.stringify(serverUrl)};

export const onOrder = live.effect([${JSON.stringify(source)}], (event, data) => {
	globalThis[${JSON.stringify(flagKey)}].effects.push({ event, id: data.id });
});

export const orderHook = live.webhooks.outbound([${JSON.stringify(source)}], {
	url: ${JSON.stringify(receiver.url)},
	urlMode: 'off',
	transform: (event, data) => ({ event, id: data.id })
});

export const orderCount = live.aggregate(${JSON.stringify(source)}, {
	count: { init: () => 0, reduce: (n) => n + 1 }
}, { topic: ${JSON.stringify(aggTopic)} });
`, 'utf8');

	const generated = _generateRegistry(liveDir, liveDir, null, false)
		.replaceAll("'svelte-realtime/server'", JSON.stringify(serverUrl));
	writeFileSync(registryFile, generated, 'utf8');

	try {
		await import(pathToFileURL(registryFile).href);
		server = await createTestServer({ handler: realtime() });

		// Publish via both platform.publish and publish() before any browser call.
		server.platform.publish(source, 'created', { id: 1 });
		publish(source, 'created', { id: 2 });

		await expect.poll(() => globalThis[flagKey].effects, { timeout: 5000 }).toEqual([
			{ event: 'created', id: 1 },
			{ event: 'created', id: 2 }
		]);
		await expect.poll(() => receiver.received.map(r => r.id), { timeout: 5000 }).toEqual([1, 2]);

		const mod = await import(pathToFileURL(ordersFile).href);
		expect(await mod.orderCount()).toEqual({ count: 2 });
	} finally {
		delete globalThis[flagKey];
	}
});

it('delivers events and relayed batches in order while loading, keeps eager watchers and live.flag immediate without double dispatch', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `orders_ord_${id}`;
	const flagTopic = `flag_ord_${id}`;

	const flag = live.flag(flagTopic, 'off');
	__registerFlag(flagTopic, 'off');

	const eagerSeen = [];
	const eagerEffect = live.effect([source], (event, data) => { eagerSeen.push(data.id); });
	__registerEffect(`eager/eff_${id}`, eagerEffect);

	const lazySeen = [];
	const gate1 = Promise.withResolvers();
	const gate2 = Promise.withResolvers();
	const lazyEff1 = live.effect([source], (event, data) => { lazySeen.push('A:' + data.id + ':' + data.note); });
	const lazyEff2 = live.effect([source], (event, data) => { lazySeen.push('B:' + data.id + ':' + data.note); });
	__registerEffect(`lazy/a_${id}`, lazy(() => gate1.promise.then(() => lazyEff1)));
	__registerEffect(`lazy/b_${id}`, lazy(() => gate2.promise.then(() => lazyEff2)));

	// First publish triggers on-demand loading; mutate payload immediately after publish.
	const p1 = { id: 1, note: 'first' };
	server.platform.publish(source, 'created', p1);
	p1.note = 'mutated';

	// Eager watcher runs immediately (on the publish microtask); lazy watchers have not loaded yet.
	await expect.poll(() => eagerSeen).toEqual([1]);
	expect(lazySeen).toEqual([]);

	// Flag updates immediately while lazy modules are still loading, even across two flips.
	server.platform.publish(flagTopic, 'set', 'on');
	await expect.poll(() => flag.get()).toBe('on');
	server.platform.publish(flagTopic, 'set', 'paused');
	await expect.poll(() => flag.get()).toBe('paused');

	// Resolve first module while second is still pending, then send batch + publishBatched + relayed batch.
	gate1.resolve();
	await Promise.resolve();
	await Promise.resolve();

	const relayedPlatform = {
		publish() { return true; },
		send() {},
		subscribe() {},
		unsubscribe() {},
		hasSubscribers() { return false; },
		deliverReceivedBatch(batch) { return batch.length; }
	};
	_activateDerived(relayedPlatform);
	relayedPlatform.deliverReceivedBatch([
		{ topic: source, event: 'created', data: { id: 2, note: 'relayed' } },
		{ topic: source, event: 'created', data: { id: 3, note: 'relayed2' } }
	]);
	server.platform.batch([
		{ topic: source, event: 'created', data: { id: 4, note: 'batched' } }
	]);
	server.platform.publishBatched([
		{ topic: source, event: 'created', data: { id: 5, note: 'pubBatched' } }
	]);

	// A gets everything as soon as its own module is there, B still loads.
	const all = ['1:first', '2:relayed', '3:relayed2', '4:batched', '5:pubBatched'];
	const seenBy = name => lazySeen.filter(x => x.startsWith(name)).map(x => x.slice(2));
	await expect.poll(() => eagerSeen).toEqual([1, 2, 3, 4, 5]);
	await expect.poll(() => seenBy('A')).toEqual(all);
	expect(seenBy('B')).toEqual([]);

	gate2.resolve();
	await _resolveAllLazy();

	await expect.poll(() => seenBy('B')).toEqual(all);
	expect(seenBy('A')).toEqual(all);
	expect(eagerSeen).toEqual([1, 2, 3, 4, 5]);
	expect(flag.get()).toBe('paused');
});

it('reports a failing live module on import and still delivers buffered events to healthy watchers', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `orders_err_${id}`;
	const reports = [];
	restoreSink = setOperationalEventSink(record => reports.push(record));

	let brokenLoads = 0;
	const healthySeen = [];
	const healthyEffect = live.effect([source], (_e, d) => { healthySeen.push(d.id); });
	const healthyAgg = live.aggregate(source, {
		count: { init: () => 0, reduce: n => n + 1 }
	}, { topic: `agg_err_${id}` });

	__registerEffect(`broken/mod_${id}`, lazy(async () => {
		brokenLoads++;
		throw new Error('syntax boom');
	}));
	__registerEffect(`healthy/eff_${id}`, lazy(async () => healthyEffect));
	__registerAggregate(`healthy/agg_${id}`, lazy(async () => healthyAgg));

	server.platform.publish(source, 'created', { id: 10 });
	server.platform.publish(source, 'created', { id: 20 });

	await expect.poll(() => healthySeen).toEqual([10, 20]);
	expect(await healthyAgg()).toEqual({ count: 2 });
	expect(reports.filter(r => r.event === 'lazy.registration.failed')).toHaveLength(1);
	expect(brokenLoads).toBe(1);

	// Subsequent publishes go directly and do not retry the broken module.
	server.platform.publish(source, 'created', { id: 30 });
	await expect.poll(() => healthySeen).toEqual([10, 20, 30]);
	expect(brokenLoads).toBe(1);
});

it('does not double-count buffered pre-load events in snapshotted aggregates while still folding plain and post-registration events', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `orders_snap_${id}`;
	let dbRows = 0;

	const slowSibling = Promise.withResolvers();
	const snapAgg = live.aggregate(source, {
		count: { init: () => 0, reduce: n => n + 1 }
	}, {
		topic: `snap_single_${id}`,
		snapshot: async () => ({ count: dbRows })
	});
	const winAgg = live.aggregate(source, {
		count: { init: () => 0, reduce: n => n + 1, combine: (...xs) => xs.reduce((a, b) => a + b, 0) }
	}, {
		topic: `snap_win_${id}`,
		windows: {
			today: { type: 'tumbling', period: 'daily' },
			all: { type: 'lifetime' },
			recent: { type: 'sliding', durationMs: 60000, slideMs: 10000 }
		},
		snapshots: {
			today: async () => ({ count: dbRows })
		}
	});
	const plainAgg = live.aggregate(source, {
		count: { init: () => 0, reduce: n => n + 1 }
	}, { topic: `snap_plain_${id}` });

	const aggLoaded = Promise.withResolvers();
	__registerAggregate(`snap/single_${id}`, lazy(async () => snapAgg));
	__registerAggregate(`snap/win_${id}`, lazy(async () => {
		aggLoaded.resolve();
		return winAgg;
	}));
	__registerAggregate(`snap/plain_${id}`, lazy(async () => plainAgg));
	__registerEffect(`snap/slow_${id}`, lazy(() => slowSibling.promise.then(() => live.effect([source], () => {}))));

	// Event 1 is already in the DB before it publishes and starts the lazy load.
	dbRows++;
	server.platform.publish(source, 'created', { id: 1 });

	await aggLoaded.promise;
	// Wait a microtask so winAgg registers and its snapshot resolves with dbRows=1.
	await new Promise(r => setTimeout(r, 10));

	// Event 2 arrives AFTER snapAgg/winAgg registered, while slowSibling is still loading.
	dbRows++;
	server.platform.publish(source, 'created', { id: 2 });

	slowSibling.resolve();
	await _resolveAllLazy();

	// Single snapshotted aggregate: snapshot=1 (includes event 1) + event 2 = 2 (NOT 3!).
	expect(await snapAgg()).toEqual({ count: 2 });
	// Windowed today (snapshotted): 1 + event 2 = 2; all & recent (no snapshot): event 1 + event 2 = 2.
	expect(await winAgg.__windowStreams.today()).toEqual({ count: 2 });
	expect(await winAgg.__windowStreams.all()).toEqual({ count: 2 });
	expect(await winAgg.__windowStreams.recent()).toEqual({ count: 2 });
	// Plain aggregate (no snapshot): event 1 + event 2 = 2.
	expect(await plainAgg()).toEqual({ count: 2 });
});

it('checks leadership when watchers run, not when the event was buffered', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `orders_leader_${id}`;
	let leader = false;
	configureCron({ leader: () => leader });

	const seen = [];
	const gate = Promise.withResolvers();
	const eff = live.effect([source], (_e, d) => { seen.push(d.id); }, { leaderOnly: true });
	__registerEffect(`leader/eff_${id}`, lazy(() => gate.promise.then(() => eff)));

	// Not leader when buffered; becomes leader before modules finish loading.
	server.platform.publish(source, 'created', { id: 1 });
	leader = true;
	gate.resolve();
	await _resolveAllLazy();
	await expect.poll(() => seen).toEqual([1]);

	// Symmetric case: leader when buffered; loses leadership before modules finish loading.
	_prepareHmr();
	const seen2 = [];
	const gate2 = Promise.withResolvers();
	const eff2 = live.effect([source], (_e, d) => { seen2.push(d.id); }, { leaderOnly: true });
	__registerEffect(`leader/eff2_${id}`, lazy(() => gate2.promise.then(() => eff2)));

	leader = true;
	server.platform.publish(source, 'created', { id: 2 });
	leader = false;
	gate2.resolve();
	await _resolveAllLazy();
	await new Promise(r => setTimeout(r, 20));
	expect(seen2).toEqual([]);
});

it('caps buffered events at 10,000, drops later events and reports overflow once', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `orders_cap_${id}`;
	const reports = [];
	restoreSink = setOperationalEventSink(record => reports.push(record));

	const gate = Promise.withResolvers();
	const agg = live.aggregate(source, {
		count: { init: () => 0, reduce: n => n + 1 },
		last: { init: () => 0, reduce: (_acc, _e, d) => d.i }
	}, { topic: `agg_cap_${id}` });
	__registerAggregate(`cap/agg_${id}`, lazy(() => gate.promise.then(() => agg)));

	for (let i = 1; i <= 10_005; i++) {
		server.platform.publish(source, 'created', { i });
	}
	gate.resolve();
	await _resolveAllLazy();

	expect(await agg()).toEqual({ count: 10_000, last: 10_000 });
	expect(reports.filter(r => r.event === 'reactive.early-events.dropped').map(r => r.attributes.dropped)).toEqual([5]);
});

it('does not buffer or load non-reactive lazy queues (cron or room-actions only)', async () => {
	holdCronClock();
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	let cronLoaded = 0;
	let roomLoaded = 0;
	__registerCron(`cron/job_${id}`, lazy(async () => {
		cronLoaded++;
		return live.cron('0 0 1 1 *', `cron_out_${id}`, async () => {});
	}));
	__registerRoomActions(`room/r_${id}`, lazy(async () => {
		roomLoaded++;
		return {};
	}));

	server.platform.publish(`unrelated_${id}`, 'created', { id: 1 });
	await new Promise(r => setTimeout(r, 20));
	expect(cronLoaded).toBe(0);
	expect(roomLoaded).toBe(0);
});

it('loads the watchers on the first event after an HMR rollback', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `orders_hmr_${id}`;

	const seen = [];
	const eff = live.effect([source], (_e, d) => { seen.push(d.id); });
	__registerEffect(`hmr/eff_${id}`, lazy(async () => eff));

	// Simulate failed HMR reload rollback before any publish.
	const snap = _prepareHmr();
	_restoreHmr(snap);

	server.platform.publish(source, 'created', { id: 1 });
	await expect.poll(() => seen).toEqual([1]);
});

it.each([true, false])('waits at a stop for modules that load (%s) and reports the events when they do not', async loads => {
	const hooks = realtime();
	server = await createTestServer({ handler: hooks });
	const source = `orders_stop_${++serial}`;
	const reports = [], seen = [];
	restoreSink = setOperationalEventSink(record => reports.push(record));
	const off = onShutdown(() => {}, { drainMs: 200 });
	__registerEffect(`stop/eff_${serial}`, lazy(async () => {
		await new Promise(r => loads && setTimeout(r, 50));
		return live.effect([source], (_e, d) => { seen.push(d.id); });
	}));
	server.platform.publish(source, 'created', { id: 1 });
	server.platform.publish(source, 'created', { id: 2 });
	const drain = await hooks.shutdown({ platform: server.platform });
	off();
	expect(drain).toMatchObject({ drained: loads, remaining: loads ? 0 : 1 });
	expect(seen).toEqual(loads ? [1, 2] : []);
	expect(reports.filter(r => r.event === 'reactive.early-events.dropped').map(r => r.attributes.dropped)).toEqual(loads ? [] : [2]);
});

it.each([true, false])('does the same for an event of a teardown handler (%s)', async loads => {
	const hooks = realtime();
	server = await createTestServer({ handler: hooks });
	const source = `orders_teardown_${++serial}`;
	const lost = countLost(), seen = [];
	const off = onShutdown(() => { publish(source, 'created', { id: 1 }); }, { drainMs: 200 });
	__registerEffect(`teardown/eff_${serial}`, lazy(async () => {
		await new Promise(r => loads && setTimeout(r, 50));
		return live.effect([source], (_e, d) => { seen.push(d.id); });
	}));
	const drain = await hooks.shutdown({ platform: server.platform });
	off();
	expect(drain).toMatchObject({ drained: true, remaining: 0 });
	expect(seen).toEqual(loads ? [1] : []);
	expect(lost).toEqual(loads ? [] : [1]);
	expect(inFlightCount()).toBe(0);
});

it('waits for the event of a teardown handler only as long as the drain has left', async () => {
	const hooks = realtime();
	server = await createTestServer({ handler: hooks });
	const source = `orders_rest_${++serial}`;
	const lost = countLost();
	const off = onShutdown(() => { publish(source, 'created', {}); }, { drainMs: 800 });
	__registerEffect(`rest/eff_${serial}`, lazy(() => new Promise(() => {})));
	_enterInFlight();
	setTimeout(_exitInFlight, 600);
	const start = performance.now();
	await hooks.shutdown({ platform: server.platform });
	off();
	expect(lost).toEqual([1]);
	expect(performance.now() - start).toBeLessThan(1300);
});

it('hands watchers the published objects, so a hidden field stays hidden and a decimal keeps its value', async () => {
	const receiver = await startWebhookReceiver();
	webhookServer = receiver.server;
	server = await createTestServer({ handler: realtime() });
	const source = `users_${++serial}`;
	class User {
		constructor(id) { this.id = id; this.passwordHash = 'secret'; this.d = [10, 50]; }
		valueOf() { return this.d[0] + this.d[1] / 100; }
		toJSON() { return { id: this.id }; }
	}
	const total = live.aggregate(source, { sum: { init: () => 0, reduce: (n, _e, d) => n + Number(d) } }, { topic: `sum_${serial}` });
	__registerWebhookOut(`users/hook_${serial}`, lazy(async () => live.webhooks.outbound([source], { url: receiver.url, urlMode: 'off' })));
	__registerAggregate(`users/sum_${serial}`, lazy(async () => total));
	server.platform.publish(source, 'created', new User(1));
	await expect.poll(() => receiver.received.length).toBe(1);
	expect(JSON.stringify(receiver.received[0])).not.toContain('secret');
	expect(await total()).toEqual({ sum: 10.5 });
});

it('delivers to the watchers of other modules when one never finishes loading, and reports that one', async () => {
	server = await createTestServer({ handler: realtime() });
	const source = `orders_hang_${++serial}`;
	const reports = [], seen = [];
	restoreSink = setOperationalEventSink(record => reports.push(record));
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		__registerEffect(`hang/a_${serial}`, lazy(() => new Promise(() => {})));
		__registerEffect(`hang/b_${serial}`, lazy(async () => live.effect([source], (_e, d) => { seen.push(d.id); })));
		server.platform.publish(source, 'created', { id: 1 });
		await vi.advanceTimersByTimeAsync(10);
		server.platform.publish(source, 'created', { id: 2 });
		await vi.advanceTimersByTimeAsync(10);
		expect(seen).toEqual([1, 2]);
		expect(inFlightCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(60000);
		const stalled = reports.filter(record => record.event === 'lazy.registration.stalled');
		expect(stalled).toHaveLength(1);
		expect(stalled[0]).toMatchObject({ attributes: { path: `hang/a_${serial}` }, message: expect.stringContaining('Every call waits for it') });
		expect(inFlightCount()).toBe(0);
	} finally { vi.useRealTimers(); }
});

it('keeps the events of a quiet topic when busy topics fill the queue', async () => {
	server = await createTestServer({ handler: realtime() });
	const source = `orders_quiet_${++serial}`;
	const gate = Promise.withResolvers();
	const seen = [], reports = [];
	restoreSink = setOperationalEventSink(record => reports.push(record.event));
	__registerEffect(`quiet/eff_${serial}`, lazy(() => gate.promise.then(() => live.effect([source], (_e, d) => { seen.push(d.id); }))));
	for (let i = 0; i < 12000; i++) server.platform.publish(`cells_${i % 300}`, 'update', { i });
	for (let id = 1; id <= 14; id++) server.platform.publish(source, 'created', { id });
	gate.resolve();
	await _resolveAllLazy();
	await expect.poll(() => seen).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
	expect(reports).not.toContain('reactive.early-events.dropped');
});

it('recomputes a derived stream for a gap notice that came before its module, and calls no effect with it', async () => {
	server = await createTestServer({ handler: realtime() });
	const source = `orders_gap_${++serial}`;
	const gate = Promise.withResolvers();
	const seen = [];
	let computed = 0;
	__registerEffect(`gap/eff_${serial}`, lazy(() => gate.promise.then(() => live.effect([source], event => { seen.push(event); }))));
	__registerDerived(`gap/der_${serial}`, lazy(() => gate.promise.then(() => live.derived([source], async () => ++computed))));
	server.platform.publish(source, '__realtime.gap', { source: 'postgres' }, { seq: false });
	server.platform.publishBatched([{ topic: source, event: '__realtime.gap', data: { source: 'postgres' }, options: { seq: false } }]);
	gate.resolve();
	await _resolveAllLazy();
	await expect.poll(() => computed).toBe(1);
	expect(seen).toEqual([]);
});

it('counts a row once when the loader fails first and another module still loads', async () => {
	server = await createTestServer({ handler: realtime() });
	const source = `orders_retry_${++serial}`;
	const slow = Promise.withResolvers();
	let rows = 0, calls = 0;
	const total = live.aggregate(source, { count: { init: () => 0, reduce: n => n + 1 } }, { topic: `retry_${serial}`, snapshot: async () => {
		if (++calls === 1) throw new Error('starting');
		return { count: rows };
	} });
	__registerAggregate(`retry/total_${serial}`, lazy(async () => total));
	__registerEffect(`retry/slow_${serial}`, lazy(() => slow.promise.then(() => live.effect([source], () => {}))));
	for (let i = 0; i < 30; i++) {
		rows++;
		server.platform.publish(source, 'created', {});
		await new Promise(r => setTimeout(r, 50));
	}
	slow.resolve();
	await _resolveAllLazy();
	expect(calls).toBe(2);
	expect(await total()).toEqual({ count: 30 });
});

it('loads lazy reactive watchers on a cold server when the very first event arrives via deliverReceivedBatch, publishBatched, or batch', async () => {
	// 1. Cold deliverReceivedBatch (zero watched topics yet)
	const id = ++serial;
	const src1 = `cold_recv_${id}`;
	const seen1 = [];
	const eff1 = live.effect([src1], (_e, d) => { seen1.push(d.id); });
	__registerEffect(`cold/recv_${id}`, lazy(async () => eff1));
	const recvPlatform = {
		publish() { return true; },
		send() {},
		subscribe() {},
		unsubscribe() {},
		hasSubscribers() { return false; },
		deliverReceivedBatch(batch) { return batch.length; }
	};
	_activateDerived(recvPlatform);
	recvPlatform.deliverReceivedBatch([
		{ topic: src1, event: 'created', data: { id: 1 } },
		{ topic: src1, event: 'created', data: { id: 2 } }
	]);
	await expect.poll(() => seen1).toEqual([1, 2]);

	// 2. Cold platform.batch (zero watched topics yet)
	_prepareHmr();
	const src2 = `cold_batch_${id}`;
	const seen2 = [];
	const eff2 = live.effect([src2], (_e, d) => { seen2.push(d.id); });
	__registerEffect(`cold/batch_${id}`, lazy(async () => eff2));
	server = await createTestServer({ handler: realtime() });
	server.platform.batch([
		{ topic: src2, event: 'created', data: { id: 10 } },
		{ topic: src2, event: 'created', data: { id: 20 } }
	]);
	await expect.poll(() => seen2).toEqual([10, 20]);

	// 3. Cold platform.publishBatched (zero watched topics yet)
	_prepareHmr();
	const src3 = `cold_pubbatch_${id}`;
	const seen3 = [];
	const eff3 = live.effect([src3], (_e, d) => { seen3.push(d.id); });
	__registerEffect(`cold/pubbatch_${id}`, lazy(async () => eff3));
	server.platform.publishBatched([
		{ topic: src3, event: 'created', data: { id: 100 } }
	]);
	await expect.poll(() => seen3).toEqual([100]);
});

it('isolates replayed buffered events from a triggering caller AsyncLocalStorage reactive depth frame', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const hopBase = `hop_${id}_`;
	const triggerTopic = `trigger_${id}`;
	const unrelatedTopic = `unrelated_${id}`;
	const aggOut = `unrelated_out_${id}`;
	const aggOut2 = `unrelated_out2_${id}`;
	const publishAtRoot = AsyncLocalStorage.snapshot();

	// Chain 7 eager effects so the 8th hop runs at depth 8 (the max reactive depth)
	// and stays pending while _resolveAllLazy() finishes inside its ALS frame.
	const holdTrigger = Promise.withResolvers();
	const flushed = Promise.withResolvers();
	for (let h = 0; h < 7; h++) {
		const from = hopBase + h;
		const to = h === 6 ? triggerTopic : hopBase + (h + 1);
		__registerEffect(`chain/${id}_${h}`, live.effect([from], () => {
			server.platform.publish(to, 'step', { h });
		}));
	}
	const downstreamSeen = [];
	const lazyAgg = live.aggregate(unrelatedTopic, {
		count: { init: () => 0, reduce: n => n + 1 }
	}, { topic: aggOut });
	const lazyAgg2 = live.aggregate(aggOut, {
		count: { init: () => 0, reduce: (_n, _e, d) => d.count }
	}, { topic: aggOut2 });
	const downstreamEff = live.effect([aggOut2], (_e, d) => { downstreamSeen.push(d.count); });

	__registerEffect(`chain/${id}_leaf`, live.effect([triggerTopic], async () => {
		// Queue lazy watchers here so the first lazy trigger happens at depth 8
		// while this effect remains active inside _reactiveDepth ALS.
		__registerAggregate(`als/agg_${id}`, lazy(async () => lazyAgg));
		__registerAggregate(`als/agg2_${id}`, lazy(async () => lazyAgg2));
		__registerEffect(`als/down_${id}`, lazy(async () => downstreamEff));
		server.platform.publish(`lazy_kick_${id}`, 'go', {});
		// Unrelated root-level publish (depth 0) arrives while lazy modules are loading.
		publishAtRoot(() => {
			server.platform.publish(unrelatedTopic, 'created', { id: 1 });
		});
		flushed.resolve();
		await holdTrigger.promise;
	}));

	// Start the depth-8 chain so the leaf triggers _resolveAllLazy() inside its ALS frame.
	server.platform.publish(hopBase + '0', 'step', {});
	await flushed.promise;
	await _resolveAllLazy();
	holdTrigger.resolve();

	// Both chained lazy aggregates and the downstream effect must fire (not dropped by depth 8 ALS).
	expect(await lazyAgg()).toEqual({ count: 1 });
	expect(await lazyAgg2()).toEqual({ count: 1 });
	await expect.poll(() => downstreamSeen).toEqual([1]);
});

it('keeps eager watchers registered mid-drain immediate without replaying pre-registration events, and honors legacy snapshot on tumbling lifetime windows', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const source = `mid_${id}`;

	const gate = Promise.withResolvers();
	const lazySeen = [];
	const lazyEff = live.effect([source], (_e, d) => { lazySeen.push(d.id); });
	let dbRows = 0;
	const tumbleLifetimeAgg = live.aggregate(source, {
		count: { init: () => 0, reduce: n => n + 1 }
	}, {
		topic: `tumble_life_${id}`,
		windows: { lifetime: { type: 'tumbling', period: 'daily' } },
		snapshot: async () => ({ count: dbRows })
	});

	__registerEffect(`mid/lazy_${id}`, lazy(() => gate.promise.then(() => lazyEff)));
	__registerAggregate(`mid/tumble_${id}`, lazy(async () => tumbleLifetimeAgg));

	dbRows = 1;
	server.platform.publish(source, 'created', { id: 1 });

	// Register an eager watcher AFTER event 1 was already buffered (mid-drain).
	const midEagerSeen = [];
	__registerEffect(`mid/eager_${id}`, live.effect([source], (_e, d) => { midEagerSeen.push(d.id); }));

	server.platform.publish(source, 'created', { id: 2 });
	await expect.poll(() => midEagerSeen).toEqual([2]);

	gate.resolve();
	await _resolveAllLazy();

	await expect.poll(() => lazySeen).toEqual([1, 2]);
	expect(midEagerSeen).toEqual([2]);
	expect(await tumbleLifetimeAgg.__windowStreams.lifetime()).toEqual({ count: 1 });
});

const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const effectOf = (topics, seen) => lazy(async () => live.effect(topics, (_event, data) => { seen.push(data); }));
const never = () => lazy(() => new Promise(() => {}));

it.each([true, false])('counts the events of the load and of the generation read in an aggregate with a generation store (answers: %s)', async answers => {
	const topic = `gen_store_${++serial}`;
	const read = Promise.withResolvers();
	const lost = [];
	restoreSink = setOperationalEventSink(record => {
		if (record.event === 'reactive.early-events.dropped') lost.push(record.attributes.dropped);
	});
	server = await createTestServer({ handler: realtime({ aggregateGenerationStore: {
		namespace: 'early', readGeneration: () => read.promise,
		issueErasure: async () => ({ namespace: 'early', sequence: '1' }), advanceGeneration: async (_topic, next) => next
	} }) });
	const total = live.aggregate(topic, { count: { init: () => 0, reduce: n => n + 1 } }, { topic: topic + '-total', forget: 'reset' });
	__registerAggregate('gen/total' + serial, lazy(async () => total));
	server.platform.publish(topic, 'x', {});
	server.platform.publish(topic, 'x', {});
	await _resolveAllLazy();
	server.platform.publish(topic, 'x', {});
	if (answers) read.resolve({ namespace: 'early', sequence: '0' });
	else read.reject(new Error('store is down'));
	await pause(5);
	server.platform.publish(topic, 'x', {});
	if (answers) expect(await total()).toEqual({ count: 4 });
	expect(lost).toEqual(answers ? [] : [3]);
});

it('loads again for the next event when a development reload replaced the registry', async () => {
	server = await createTestServer({ handler: realtime() });
	const topic = `reload_${++serial}`;
	const seen = [];
	__registerEffect('reload/a' + serial, never());
	server.platform.publish(topic, 'x', 1);
	await pause(5);
	_prepareHmr();
	__registerEffect('reload/a' + serial, effectOf([topic], seen));
	await pause(20);
	expect(seen).toEqual([1]);
	server.platform.publish(topic, 'x', 2);
	await pause(20);
	expect(seen).toEqual([1, 2]);
	expect(inFlightCount()).toBe(0);
});

it('holds up no stop when the registry of a development reload has no watchers', async () => {
	server = await createTestServer({ handler: realtime() });
	__registerEffect('reload/b' + ++serial, never());
	server.platform.publish('reload_b', 'x', 1);
	await pause(5);
	expect(inFlightCount()).toBe(1);
	_prepareHmr();
	__registerCron('reload/cron' + serial, lazy(async () => live.cron('0 0 1 1 *', 'reload:cron', () => {})));
	await pause(20);
	expect(inFlightCount()).toBe(0);
});

it('gives a watcher no event twice when a development reload comes while a sibling loads', async () => {
	server = await createTestServer({ handler: realtime() });
	const topic = `reload_${++serial}`;
	const seen = [];
	const register = (name, loader) => __registerEffect('twice/' + name + serial, loader);
	register('a', effectOf([topic], seen));
	register('b', never());
	server.platform.publish(topic, 'x', 1);
	await pause(20);
	server.platform.publish(topic, 'x', 2);
	await pause(5);
	expect(seen).toEqual([1, 2]);
	_prepareHmr();
	const late = [];
	register('a', effectOf([topic], seen));
	register('b', effectOf([topic], late));
	await pause(20);
	expect(seen).toEqual([1, 2]);
	expect(late).toEqual([1, 2]);
});

it('loads after a development reload that took longer than calls wait for it', async () => {
	server = await createTestServer({ handler: realtime() });
	const topic = `reload_${++serial}`;
	const seen = [];
	const finish = _beginHmrReload(30);
	__registerEffect('slow/a' + serial, effectOf([topic], seen));
	server.platform.publish(topic, 'x', 1);
	await pause(80);
	finish();
	server.platform.publish(topic, 'x', 2);
	await pause(20);
	expect(seen).toEqual([1, 2]);
});

it('replays events in publish order across topics, each in the context of its own publish', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const request = new AsyncLocalStorage();
	const seen = [];
	__registerEffect('context/a' + id, lazy(async () => {
		await pause(5);
		return live.effect(['ctx_b' + id, 'ctx_a' + id], (_event, data) => { seen.push([data, request.getStore()]); });
	}));
	request.run('A', () => server.platform.publish('ctx_a' + id, 'x', 1));
	request.run('B', () => server.platform.publish('ctx_b' + id, 'x', 2));
	request.run('C', () => server.platform.publish('ctx_a' + id, 'x', 3));
	await _resolveAllLazy();
	await pause(5);
	expect(seen).toEqual([[1, 'A'], [2, 'B'], [3, 'C']]);
});

it('keeps no events once a replaced registration has loaded', async () => {
	server = await createTestServer({ handler: realtime() });
	const topic = `replaced_${++serial}`;
	const seen = [];
	__registerEffect('replaced/a' + serial, never());
	__registerEffect('replaced/a' + serial, effectOf([topic], seen));
	server.platform.publish(topic, 'x', 1);
	await pause(20);
	expect(seen).toEqual([1]);
	expect(_lazyWatchers.size).toBe(0);
	expect(inFlightCount()).toBe(0);
});

it.each([['bytes', 80, 0], ['topics', 0, 20001]])('bounds the %s that wait, and reports each loss once', async (_what, megabytes, topics) => {
	const lost = [];
	restoreSink = setOperationalEventSink(record => {
		if (record.event === 'reactive.early-events.dropped') lost.push(record.attributes.dropped);
	});
	server = await createTestServer({ handler: realtime() });
	const { platform } = server;
	const id = ++serial;
	const load = Promise.withResolvers();
	const seen = [], big = [];
	const watch = (name, topic, list) => __registerEffect(name + id, lazy(() => load.promise.then(() => live.effect([topic], (_event, data) => { list.push(data); }))));
	watch('names/a', 'names' + id, seen);
	watch('names/b', 'big' + id, big);
	watch('names/c', 'big' + id, []);
	for (let i = 0; i < megabytes; i++) platform.publish('big' + id, 'x', 'x'.repeat(1024 * 1024));
	platform.publish('names' + id, 'x', 1);
	for (let i = 0; i < topics; i++) platform.publish('user' + i, 'x', 1);
	load.resolve();
	await _resolveAllLazy();
	await pause(5);
	expect(seen).toEqual([1]);
	// Topics past the limit are only counted, once everything has loaded.
	if (topics) return expect(lost).toEqual([2]);
	expect(big.length).toBeGreaterThan(60);
	expect(big.length).toBeLessThan(64);
	expect(lost).toEqual([80 - big.length]);
}, 20_000);

/** Count what `reactive.early-events.dropped` reports. */
function countLost() {
	const lost = [];
	restoreSink = setOperationalEventSink(record => {
		if (record.event === 'reactive.early-events.dropped') lost.push(record.attributes.dropped);
	});
	return lost;
}

const effectAfter = (gate, topics, seen) => lazy(() => gate.promise.then(() => live.effect(topics, (_event, data) => { seen.push(data.id ?? data); })));

it('keeps waiting events when one event is larger than all the room, and makes room for a quiet topic by size', async () => {
	const lost = countLost();
	server = await createTestServer({ handler: realtime() });
	const { platform } = server, id = ++serial, load = Promise.withResolvers(), seen = [];
	__registerEffect('size/a' + id, effectAfter(load, ['orders' + id], seen));
	const megabyte = 'x'.repeat(1024 * 1024);
	platform.publish('orders' + id, 'x', 1);
	platform.publish('blob' + id, 'x', 'x'.repeat(65 * 1024 * 1024));
	// Many small events on one topic hold less than a few large ones on another.
	for (let i = 0; i < 200; i++) platform.publish('small' + id, 'x', i);
	for (let i = 0; i < 70; i++) platform.publish('blob' + id, 'x', megabyte);
	platform.publish('orders' + id, 'x', 2);
	const small = [];
	__registerEffect('size/b' + id, effectAfter(load, ['small' + id], small));
	load.resolve();
	await _resolveAllLazy();
	await pause(5);
	expect(seen).toEqual([1, 2]);
	expect(small).toHaveLength(200);
	expect(lost).toEqual([]);
});

it('uses the room of events that it gave up', async () => {
	server = await createTestServer({ handler: realtime() });
	const { platform } = server, id = ++serial, load = Promise.withResolvers(), seen = [];
	__registerEffect('room/a' + id, effectAfter(load, ['wanted' + id], seen));
	for (let i = 0; i < 6; i++) platform.publish('bulk' + id, 'x', 'x'.repeat(10 * 1024 * 1024));
	// Each needs the room of one large event, and then fits beside the others.
	for (let i = 0; i < 10; i++) platform.publish('wanted' + id, 'x', { id: i, text: 'x'.repeat(1024 * 1024) });
	load.resolve();
	await _resolveAllLazy();
	await pause(5);
	expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

it.each([
	['number keys', () => Array.from({ length: 6000 }, () => ({ 1023: 0 }))],
	['key names', () => ({ ['k'.repeat(65 * 1024 * 1024)]: 0 })]
])('counts the memory that %s take', async (_what, make) => {
	const lost = countLost();
	server = await createTestServer({ handler: realtime() });
	const topic = 'keys' + ++serial, load = Promise.withResolvers(), seen = [];
	__registerEffect('keys/a' + serial, effectAfter(load, [topic], seen));
	// Sparse ids take little room, however high they are.
	const byId = Array.from({ length: 2000 }, (_, i) => [{ [70000 + i]: 0 }, { 1000: 0, 2000: 0, 3000: 0, 4000: 0, 5000: 0 }]);
	server.platform.publish(topic, 'x', { id: 1, byId });
	server.platform.publish(topic, 'x', make());
	load.resolve();
	await _resolveAllLazy();
	await pause(5);
	expect(seen).toEqual([1]);
	expect(lost).toEqual([1]);
});

it('keeps a short text without the long one it was cut from', () => {
	const script = `
		import '${serverUrl}';
		import { _copyEventData } from '${new URL('./server/reactive.js', serverUrl)}';
		const heap = () => { for (let i = 0; i < 4; i++) gc(); return process.memoryUsage().heapUsed; };
		const long = i => i + 'x'.repeat(1000000);
		const before = heap(), kept = [];
		for (let i = 0; i < 40; i++) kept.push(_copyEventData({ preview: long(i).slice(0, 200), tags: [long(i).slice(5, 50)] }), _copyEventData(long(i).slice(0, 99)));
		process.stdout.write(String(heap() - before));
		if (kept[0].preview !== long(0).slice(0, 200)) throw new Error('changed');`;
	const held = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf8', windowsHide: true });
	expect(Number(held)).toBeLessThan(5_000_000);
});

it.each(['before', 'after'])('counts nobody in an aggregate who was erased while its module loaded (later events: %s)', async later => {
	const topic = 'erased' + ++serial, load = Promise.withResolvers();
	const names = { names: { init: () => [], reduce: (list, _event, data) => [...list, data.user] } };
	const privacy = { k: 2, contributor: data => data.user };
	const personal = live.aggregate(topic, names, { topic: topic + '-names', forget: 'reset' });
	const amount = live.aggregate(topic, { n: { init: () => 0, reduce: n => n + 1 } }, { topic: topic + '-amount', forget: 'retain', privacy });
	server = await createTestServer({ handler: realtime({ aggregateGenerationStore: null }) });
	__registerAggregate('erased/names' + serial, lazy(() => load.promise.then(() => personal)));
	__registerAggregate('erased/amount' + serial, lazy(() => load.promise.then(() => amount)));
	const { platform } = server;
	for (const user of ['anna', 'ben']) platform.publish(topic, 'x', { user });
	await live.forget('anna', { tenantId: null });
	if (later === 'before') platform.publish(topic, 'x', { user: 'carl' });
	load.resolve();
	await _resolveAllLazy();
	if (later === 'after') platform.publish(topic, 'x', { user: 'carl' });
	expect(await personal()).toEqual({ names: ['carl'] });
	const entry = aggregateRegistry.get('erased/amount' + serial);
	expect(entry.state).toEqual({ n: 3 });
	expect([...entry.cohort]).toEqual(['carl']);
});

it('does not walk what a row points at', async () => {
	const relayed = [], id = ++serial, load = Promise.withResolvers(), seen = [];
	const bus = { activate() {}, deactivate() {}, wrap: platform => ({ publish(topic, event, data, options) {
		const sent = platform.publish(topic, event, data, options);
		relayed.push(data);
		return sent;
	} }) };
	server = await createTestServer({ handler: realtime({ bus }) });
	try {
		__registerEffect('row/a' + id, effectAfter(load, ['rows' + id], seen));
		class Row {
			constructor(key, connection) { this.id = key; this.connection = connection; }
			toJSON() { return { id: this.id }; }
		}
		let chain = null;
		for (let i = 0; i < 20_000; i++) chain = { next: chain };
		const cache = Array.from({ length: 10 }, () => 'x'.repeat(10 * 1024 * 1024));
		server.platform.publish('rows' + id, 'x', { id: 'first' });
		server.platform.publish('rows' + id, 'x', new Row('chain', chain));
		server.platform.publish('rows' + id, 'x', [new Row('cache', { cache })]);
		server.platform.publish('rows' + id, 'x', { id: 'last' });
		expect(relayed).toHaveLength(4);
		load.resolve();
		await _resolveAllLazy();
		await pause(5);
		expect(seen.map(row => row[0]?.id ?? row)).toEqual(['first', 'chain', 'cache', 'last']);
	} finally { setBus(null); }
});

it.each(['its bus projection fails', 'its data can be read only once'])('sends an event that cannot be kept, and says so: %s', async reason => {
	const reports = [], relayed = [];
	restoreSink = setOperationalEventSink(record => reports.push(record.event));
	const bus = { activate() {}, deactivate() {}, resolvePublishData(data) {
		if (reason.startsWith('its bus')) throw new Error('projection');
		return data;
	}, wrap: platform => ({ publish(topic, ...rest) {
		const sent = platform.publish(topic, ...rest);
		relayed.push(topic);
		return sent;
	} }) };
	server = await createTestServer({ handler: realtime({ bus }) });
	try {
		__registerEffect('kept/a' + ++serial, never());
		let reads = 0;
		server.platform.publish('unkept' + serial, 'x', { get id() {
			if (reads++ > 0) throw new Error('gone');
			return 1;
		} });
		expect(relayed).toEqual(['unkept' + serial]);
		expect(reports).toEqual(['reactive.watcher.failed']);
	} finally { setBus(null); }
});

it('loads a watcher that is queued after the others have loaded', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial, seen = [];
	__registerEffect('later/a' + id, effectOf(['later' + id], []));
	server.platform.publish('later' + id, 'x', 1);
	await pause(20);
	__registerEffect('later/b' + id, effectOf(['later' + id], seen));
	server.platform.publish('later' + id, 'x', 2);
	await pause(20);
	expect(seen).toEqual([2]);
});

it('keeps the request of each publish that goes through a handler context', async () => {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial, request = new AsyncLocalStorage(), seen = [];
	const ctx = _getCtxHelpers(server.platform);
	__registerEffect('request/a' + id, lazy(async () => live.effect(['calls' + id], (_event, data) => { seen.push([data, request.getStore()]); })));
	request.run('A', () => ctx.publish('calls' + id, 'x', 1));
	request.run('B', () => ctx.batch([{ topic: 'other' + id, event: 'x', data: 1 }]));
	request.run('C', () => ctx.publish('calls' + id, 'x', 2));
	await pause(20);
	expect(seen).toEqual([[1, 'A'], [2, 'C']]);
});

it.each(['replaced', 'undone'])('loses no event between two development reloads, the second %s', async second => {
	server = await createTestServer({ handler: realtime() });
	const topic = `reload_${++serial}`, seen = [];
	const send = data => server.platform.publish(topic, 'x', data);
	const register = loader => {
		__registerEffect('reloads/a' + serial, loader);
		__registerEffect('reloads/b' + serial, never());
	};
	register(effectOf([topic], seen));
	send(1);
	await pause(20);
	const before = _prepareHmr();
	register(never());
	send(2);
	await pause(5);
	if (second === 'undone') _restoreHmr(before);
	else {
		_prepareHmr();
		register(effectOf([topic], seen));
	}
	send(3);
	await pause(20);
	expect(seen).toEqual([1, 2, 3]);
	// Whichever way it came back, the next reload repeats nothing.
	_prepareHmr();
	register(effectOf([topic], seen));
	send(4);
	await pause(20);
	expect(seen).toEqual([1, 2, 3, 4]);
});

it('gives a loaded watcher the events of a development reload that is undone', async () => {
	server = await createTestServer({ handler: realtime() });
	const topic = `undone_${++serial}`, seen = [];
	const send = data => server.platform.publish(topic, 'x', data);
	__registerEffect('undone/a' + serial, effectOf([topic], seen));
	send(1);
	await pause(20);
	const before = _prepareHmr();
	__registerEffect('undone/a' + serial, never());
	send(2);
	await pause(5);
	_restoreHmr(before);
	send(3);
	await pause(20);
	expect(seen).toEqual([1, 2, 3]);
	expect(inFlightCount()).toBe(0);
});

it('frees the room of an aggregate that is replaced while its generation is read', async () => {
	const lost = countLost();
	server = await createTestServer({ handler: realtime({ aggregateGenerationStore: {
		namespace: 'early', readGeneration: () => new Promise(() => {}),
		issueErasure: async () => ({ namespace: 'early', sequence: '1' }), advanceGeneration: async (_topic, next) => next
	} }) });
	const topic = `gen_replaced_${++serial}`, path = 'gen/replaced' + serial;
	const register = () => __registerAggregate(path, live.aggregate(topic, { count: { init: () => 0 } }, { topic: topic + '-total', forget: 'reset' }));
	for (const remove of [_prepareHmr, () => {}, () => {}]) {
		register();
		for (let i = 0; i < 40; i++) server.platform.publish(topic, 'x', 'x'.repeat(1024 * 1024));
		expect(aggregateRegistry.get(path)._untilGeneration.events).toHaveLength(40);
		remove();
	}
	expect(lost).toEqual([40, 40]);
});

it.each(['erased', 'stopped', 'full'])('releases the events of a generation read that is %s', async (end) => {
	const lost = countLost();
	const hooks = realtime({ aggregateGenerationStore: {
		namespace: 'early', readGeneration: () => new Promise(() => {}),
		issueErasure: async () => ({ namespace: 'early', sequence: '1' }), advanceGeneration: async (_topic, next) => next
	} });
	server = await createTestServer({ handler: hooks });
	const { platform } = server, topic = `gen_wait_${++serial}`;
	const names = [topic, topic + '_b'];
	const totals = names.map(source => live.aggregate(source, { count: { init: () => 0, reduce: n => n + 1 } }, { topic: source + '-total', forget: 'reset' }));
	totals.forEach((total, i) => __registerAggregate(`gen/wait${i}_${serial}`, lazy(async () => total)));
	await _resolveAllLazy();
	const kept = i => aggregateRegistry.get(`gen/wait${i}_${serial}`)._untilGeneration;
	if (end === 'full') {
		// Both aggregates share the room, and one of them also ends at its own count.
		for (let i = 0; i < 40; i++) for (const name of names) platform.publish(name, 'x', 'x'.repeat(1024 * 1024));
		expect(kept(0).events.length + kept(1).events.length).toBe(63);
		await live.forget('anybody', { platform, aggregateErasure: { namespace: 'early', sequence: '1' } });
		for (const name of names) for (let i = 0; i < 40; i++) platform.publish(name, 'x', 1);
		expect(await totals[0]()).toEqual({ count: 40 });
		// The room is free again for the next one.
		__registerAggregate('gen/next' + serial, live.aggregate(topic + '_c', { count: { init: () => 0 } }, { topic: topic + '_c-total', forget: 'reset' }));
		for (let i = 0; i < 40; i++) platform.publish(topic + '_c', 'x', 'x'.repeat(1024 * 1024));
		expect(aggregateRegistry.get('gen/next' + serial)._untilGeneration.events).toHaveLength(40);
		return;
	}
	platform.publish(topic, 'x', { user: 'erased' });
	platform.publish(topic, 'x', { user: 'other' });
	expect(kept(0).events).toHaveLength(2);
	if (end === 'erased') {
		await live.forget('erased', { platform, aggregateErasure: { namespace: 'early', sequence: '1' } });
		expect(kept(0)).toBe(null);
		platform.publish(topic, 'x', { user: 'other' });
		expect(await totals[0]()).toEqual({ count: 1 });
		expect(lost).toEqual([]);
	} else {
		const off = onShutdown(() => {}, { drainMs: 50 });
		await hooks.shutdown({ platform });
		off();
		expect(lost).toEqual([2]);
	}
});

it('keeps at most 10,000 events for a generation read', async () => {
	const lost = countLost(), read = Promise.withResolvers();
	server = await createTestServer({ handler: realtime({ aggregateGenerationStore: {
		namespace: 'early', readGeneration: () => read.promise,
		issueErasure: async () => ({ namespace: 'early', sequence: '1' }), advanceGeneration: async (_topic, next) => next
	} }) });
	const topic = `gen_cap_${++serial}`;
	const total = live.aggregate(topic, { count: { init: () => 0, reduce: n => n + 1 } }, { topic: topic + '-total', forget: 'reset' });
	__registerAggregate('gen/cap' + serial, lazy(async () => total));
	await _resolveAllLazy();
	for (let i = 0; i < 10_003; i++) server.platform.publish(topic, 'x', i);
	read.resolve({ namespace: 'early', sequence: '0' });
	expect(await total()).toEqual({ count: 10_000 });
	expect(lost).toEqual([3]);
});

it('keeps the lock of a publisher away from the modules and watchers that its first event starts', async () => {
	server = await createTestServer({ handler: realtime() });
	const seen = {};
	const note = (key, value) => { seen[key] = _carriesLock(); return value; };
	const source = 'locked_' + ++serial;
	__registerEffect('shop/mail', lazy(async () => {
		note('module');
		return live.effect([source], () => { note('effect'); });
	}));
	__registerAggregate('shop/count', lazy(async () => live.aggregate(source, { n: { init: () => 0, reduce: (n) => n + 1 } }, {
		topic: source + '_count', snapshot: async () => note('snapshot', { n: 5 })
	})), source + '_count');
	__registerDerived('shop/total', lazy(async () => live.derived([source], () => note('derived', 1))));
	await live.lock('order', async () => {
		server.platform.publish(source, 'created', {});
		await expect.poll(() => Object.keys(seen).toSorted()).toEqual(['derived', 'effect', 'module', 'snapshot']);
		expect(_carriesLock()).toBe(true);
	})({});
	expect(seen).toEqual({ derived: false, effect: false, module: false, snapshot: false });
});

it('reads the start value of an aggregate outside the lock of the code that registers it', async () => {
	let carried;
	await live.lock('order', async () => {
		__registerAggregate('shop/count', live.aggregate('locked_now', { n: { init: () => 0, reduce: (n) => n + 1 } }, {
			topic: 'locked_now_count', snapshot: async () => { carried = _carriesLock(); return { n: 5 }; }
		}), 'locked_now_count');
		await expect.poll(() => carried).toBe(false);
	})({});
});
