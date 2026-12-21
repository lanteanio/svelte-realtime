import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live,
	realtime,
	createMessage,
	setBus,
	setOperationalEventSink,
	__register,
	__registerEffect,
	__registerDerived,
	__registerAggregate,
	__registerWebhookOut,
	_prepareHmr,
	_activateDerived,
	_resetAggregates,
	_resetCoalesceRegistry,
	_resetTransformRegistry,
	_resetRedactRegistry,
	_resetReplayRouting
} from '../src/server.js';
import { _getCtxHelpers } from '../src/server/ctx.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';

const RECEIVED_COALESCED = Symbol.for('svelte-realtime.received-coalesced.v1');

let seq = 0;

function makeWebhookReceiver() {
	const received = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			try {
				received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch {
				received.push(null);
			}
			res.writeHead(200);
			res.end('ok');
		});
	});
	return {
		received,
		listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))),
		close: () => new Promise((r) => server.close(r))
	};
}

describe('coalesceBy observers (effects, derived, aggregates, webhooks)', () => {
	const servers = [];
	const sockets = [];
	const httpServers = [];
	const timers = [];

	afterEach(async () => {
		setBus(null);
		setOperationalEventSink(null);
		for (const t of timers.splice(0)) clearTimeout(t);
		for (const ws of sockets.splice(0)) {
			if (ws.readyState !== WebSocket.CLOSED) ws.close();
		}
		for (const srv of servers.splice(0)) await srv.close();
		for (const hs of httpServers.splice(0)) await hs.close();
		_prepareHmr();
		_resetAggregates();
		_resetCoalesceRegistry();
		_resetTransformRegistry();
		_resetRedactRegistry();
		_resetReplayRouting();
		_resetTenantResolver();
	});

	const waitFor = async (pred, label = 'condition', timeoutMs = 3000) => {
		const end = Date.now() + timeoutMs;
		while (!pred()) {
			if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
			await new Promise((r) => setTimeout(r, 10));
		}
	};

	async function openSocket(wsUrl) {
		const frames = [];
		const ws = new WebSocket(wsUrl);
		sockets.push(ws);
		ws.addEventListener('message', ({ data }) => {
			const parsed = JSON.parse(data);
			if (parsed.type === 'batch' && Array.isArray(parsed.events)) {
				frames.push(...parsed.events);
			} else {
				frames.push(parsed);
			}
		});
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', reject, { once: true });
		});
		ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
		return { ws, frames };
	}

	async function rpcCall(conn, rpc, args = [], stream = false) {
		const id = 'rpc-' + (++seq);
		conn.ws.send(JSON.stringify({ rpc, id, args, stream }));
		await waitFor(() => conn.frames.some((f) => f.topic === '__rpc' && f.event === id), `rpc ${rpc}`);
		const reply = conn.frames.find((f) => f.topic === '__rpc' && f.event === id);
		expect(reply.data, JSON.stringify(reply.data)).toMatchObject({ ok: true });
		return reply.data;
	}

	it.each([
		['publish', 0],
		['publish', 1],
		['publish', 2],
		['batch', 0],
		['batch', 1],
		['batch', 2],
		['batchFn', 1],
		['publishBatched', 0],
		['publishBatched', 1],
		['publishBatched', 2]
	])('notifies effect, derived, aggregate and outbound webhook once per publish (%s, viewers=%i)', async (method, viewerCount) => {
		const id = ++seq;
		const topic = `prices-${id}`;
		const aggTopic = `prices-agg-${id}`;
		const streamRoute = `market/prices-${id}`;
		const derivedRoute = `market/derived-${id}`;
		const writeRoute = `market/write-${id}`;

		const hookServer = makeWebhookReceiver();
		httpServers.push(hookServer);
		const port = await hookServer.listen();

		const hooks = realtime();
		const server = await createTestServer({ handler: hooks });
		servers.push(server);

		const effectSeen = [];
		let derivedRuns = 0;
		const aggEvents = [];

		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.symbol,
			transform: (d) => ({ symbol: d.symbol, price: d.price, secret: d.secret }),
			piiRedact: { fields: { secret: 'omit' } }
		})));
		__registerEffect(`market/effect-${id}`, live.effect([topic], (event, data) => {
			effectSeen.push({ event, data });
		}));
		const derivedFn = live.public(live.derived([topic], () => ({ runs: ++derivedRuns }), {
			topic: `prices-derived-${id}`
		}));
		__registerDerived(derivedRoute, derivedFn);
		__register(derivedRoute, derivedFn);
		__registerAggregate(`market/agg-${id}`, live.aggregate(topic, {
			count: { init: () => 0, reduce: (n, _ev, d) => { aggEvents.push(d); return n + 1; } },
			sum: { init: () => 0, reduce: (s, _ev, d) => s + (d?.price ?? 0) }
		}, { topic: aggTopic }));
		__registerWebhookOut(`market/wh-${id}`, live.webhooks.outbound([topic], {
			url: `http://127.0.0.1:${port}/hook`,
			urlMode: 'off'
		}));
		__register(writeRoute, live.public(live((ctx, items) => {
			if (method === 'publish') {
				for (const item of items) ctx.publish(topic, 'set', item);
				return true;
			}
			if (method === 'batch') {
				return ctx.batch(items.map((data) => ({ topic, event: 'set', data })));
			}
			if (method === 'batchFn') {
				return ctx.batch(() => {
					for (const item of items) ctx.publish(topic, 'set', item);
				});
			}
			return ctx.publishBatched(items.map((data) => ({ topic, event: 'set', data })));
		})));

		const derivedClient = await openSocket(server.wsUrl);
		await rpcCall(derivedClient, derivedRoute, [], true);
		const runsBefore = derivedRuns;

		const viewers = [];
		for (let i = 0; i < viewerCount; i++) {
			const c = await openSocket(server.wsUrl);
			await rpcCall(c, streamRoute, [], true);
			viewers.push(c);
		}
		const publisher = await openSocket(server.wsUrl);

		// Two rapid updates for the SAME coalesce key: observers must see BOTH
		// projected/redacted values, not only the coalesced survivor.
		await rpcCall(publisher, writeRoute, [[
			{ symbol: 'AAPL', price: 100, secret: 'raw-1' },
			{ symbol: 'AAPL', price: 105, secret: 'raw-2' }
		]]);

		await waitFor(() => effectSeen.length === 2, 'effect saw both publishes');
		await waitFor(() => derivedRuns > runsBefore, 'derived recomputed');
		await waitFor(() => hookServer.received.length === 2, 'webhook received both publishes');
		await new Promise((r) => setTimeout(r, 30));

		const expected = [
			{ symbol: 'AAPL', price: 100 },
			{ symbol: 'AAPL', price: 105 }
		];
		expect(effectSeen).toEqual([
			{ event: 'set', data: expected[0] },
			{ event: 'set', data: expected[1] }
		]);
		expect(aggEvents).toEqual(expected);
		expect(hookServer.received.map((p) => p.data)).toEqual(expected);
		expect(hookServer.received.every((p) => !('secret' in (p.data || {})))).toBe(true);
	});

	it('isolates a throwing watcher on the coalesced lane and skips watchers when coalesceBy/transform drops an event', async () => {
		const id = ++seq;
		const topic = `guard-${id}`;
		const streamRoute = `guard/stream-${id}`;
		const writeRoute = `guard/write-${id}`;

		const failures = [];
		setOperationalEventSink((ev) => { if (ev.event === 'reactive.watcher.failed') failures.push(ev); });

		const hooks = realtime();
		const server = await createTestServer({ handler: hooks });
		servers.push(server);

		const onDrop = vi.fn();
		const effectSeen = [];

		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => {
				if (d.badKey) throw new Error('bad key');
				return d.symbol;
			},
			transform: (d) => {
				if (d.badTransform) throw new Error('bad transform');
				return { symbol: d.symbol, price: d.price };
			},
			onError: onDrop
		})));
		__registerAggregate(`guard/bad-agg-${id}`, live.aggregate(topic, {
			boom: { init: () => 0, reduce: () => { throw new Error('reducer exploded'); } }
		}, { topic: `guard-agg-${id}` }));
		__registerEffect(`guard/effect-${id}`, live.effect([topic], (event, data) => {
			effectSeen.push({ event, data });
		}));
		__register(writeRoute, live.public(live((ctx, item, mode) => {
			if (mode === 'batch') return ctx.batch([{ topic, event: 'set', data: item }]);
			if (mode === 'publishBatched') return ctx.publishBatched([{ topic, event: 'set', data: item }]);
			return ctx.publish(topic, 'set', item);
		})));

		const viewer = await openSocket(server.wsUrl);
		await rpcCall(viewer, streamRoute, [], true);
		viewer.frames.length = 0;

		const pub = await openSocket(server.wsUrl);
		// Throwing watcher must NOT turn the publish into a refusal across any surface.
		for (const mode of ['publish', 'batch', 'publishBatched']) {
			const reply = await rpcCall(pub, writeRoute, [{ symbol: 'MSFT', price: 10 }, mode]);
			if (mode === 'publish') expect(reply.data).toBe(true);
		}
		await waitFor(() => failures.length === 3, 'watcher failure contained');
		await waitFor(() => viewer.frames.filter((f) => f.topic === topic).length >= 1, 'viewer received coalesced frame');

		// Dropped publishes (coalesceBy / transform throw caught by onError) must NOT fire watchers.
		const failuresBeforeDrop = failures.length;
		await rpcCall(pub, writeRoute, [{ badKey: true }, 'publish']);
		await rpcCall(pub, writeRoute, [{ symbol: 'X', badTransform: true }, 'batch']);
		await new Promise((r) => setTimeout(r, 30));
		expect(onDrop).toHaveBeenCalledTimes(2);
		expect(failures.length).toBe(failuresBeforeDrop);
		// A throwing aggregate does not hold back the effect either.
		expect(effectSeen.map((e) => e.data)).toEqual(Array(3).fill({ symbol: 'MSFT', price: 10 }));
	});

	it('notifies watchers through createMessage({ platform }) wrappers and tenant/shared helpers', async () => {
		const id = ++seq;
		const tenantTopic = `tquotes-${id}`;
		const sharedTopic = `squotes-${id}`;
		const tenantStream = `wrap/tstream-${id}`;
		const sharedStream = `wrap/sstream-${id}`;
		const writeRoute = `wrap/write-${id}`;

		_setTenantResolver((user) => user?.tenant ?? null);

		const hooks = realtime({ tenant: (user) => user?.tenant ?? null });
		// Wrap platform into a plain object without base prototype to exercise
		// linkPlatformCapabilities / getPlatformParent resolution.
		const wrappedMessage = createMessage({
			platform: (p) => {
				const plain = {};
				for (let cur = p; cur && cur !== Object.prototype; cur = Object.getPrototypeOf(cur)) {
					for (const key of Object.getOwnPropertyNames(cur)) {
						if (key === 'constructor' || key in plain) continue;
						const val = p[key];
						plain[key] = typeof val === 'function' ? val.bind(p) : val;
					}
				}
				return plain;
			}
		});
		const server = await createTestServer({
			handler: {
				...hooks,
				message: wrappedMessage,
				upgrade(req) {
					const u = new URL(req.url, 'http://localhost');
					return { id: u.searchParams.get('id') || 'u1', tenant: u.searchParams.get('tenant') || null };
				}
			}
		});
		servers.push(server);

		const seenTenant = [];
		const seenShared = [];

		__register(tenantStream, live.public(live.stream(tenantTopic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.k,
			transform: (d) => ({ v: d.v })
		})));
		__register(sharedStream, live.public(live.stream(sharedTopic, () => null, {
			scope: 'shared',
			merge: 'set',
			coalesceBy: (d) => d.k,
			transform: (d) => ({ v: d.v })
		})));
		__registerEffect(`wrap/teff-${id}`, live.effect([`@t/acme/${tenantTopic}`], (ev, data) => {
			seenTenant.push({ ev, data });
		}));
		__registerEffect(`wrap/seff-${id}`, live.effect([sharedTopic], (ev, data) => {
			seenShared.push({ ev, data });
		}, { scope: 'shared' }));
		__register(writeRoute, live.public(live((ctx) => {
			ctx.publish(tenantTopic, 'set', { k: 'a', v: 1 });
			ctx.shared.publish(sharedTopic, 'set', { k: 'b', v: 2 });
			ctx.batch([{ topic: tenantTopic, event: 'set', data: { k: 'a', v: 3 } }]);
			ctx.shared.publishBatched([{ topic: sharedTopic, event: 'set', data: { k: 'b', v: 4 } }]);
			return true;
		})));

		const viewer = await openSocket(`${server.wsUrl}?id=v1&tenant=acme`);
		await rpcCall(viewer, tenantStream, [], true);
		await rpcCall(viewer, sharedStream, [], true);
		await rpcCall(viewer, writeRoute, []);

		await waitFor(() => seenTenant.length === 2 && seenShared.length === 2, 'wrapped tenant and shared effects');
		await new Promise((r) => setTimeout(r, 30));
		expect(seenTenant).toEqual([
			{ ev: 'set', data: { v: 1 } },
			{ ev: 'set', data: { v: 3 } }
		]);
		expect(seenShared).toEqual([
			{ ev: 'set', data: { v: 2 } },
			{ ev: 'set', data: { v: 4 } }
		]);
	});

	it.each([
		[0, 0],
		[0, 2],
		[1, 0],
		[2, 2]
	])('notifies watchers on both publishing and receiving instances across a coalesced bus (viewersA=%i, viewersB=%i)', async (viewersA, viewersB) => {
		const id = ++seq;
		const topic = `cluster-prices-${id}`;
		const streamRoute = `cluster/stream-${id}`;
		const writeRoute = `cluster/write-${id}`;

		const hookServer = makeWebhookReceiver();
		httpServers.push(hookServer);
		const port = await hookServer.listen();

		let serverA;
		let serverB;
		const effectCalls = [];
		const aggCalls = [];

		// Simulate the extensions Redis pub/sub coalesced bus contract:
		// relayCoalesced delivers to peer instances via per-socket sendCoalesced
		// AND invokes platform[Symbol.for('svelte-realtime.received-coalesced.v1')]
		// once per accepted value, independently of local subscribers.
		setBus({
			wrap(surrogate) {
				return {
					publish(t, ev, data, opts) {
						return surrogate.publish(t, ev, data, opts);
					},
					relayCoalesced(t, ev, data, coalesceKey) {
						const peer = serverB?.platform;
						if (!peer) return false;
						timers.push(setTimeout(() => {
							const fullKey = t + '\0' + (coalesceKey == null ? '' : coalesceKey);
							peer.forEachSubscriber(t, (ws) => {
								peer.sendCoalesced(ws, { key: fullKey, topic: t, event: ev, data });
							});
							peer[RECEIVED_COALESCED]?.(t, ev, data);
						}, 0));
						return true;
					}
				};
			}
		});

		const hooksA = realtime();
		serverA = await createTestServer({ handler: hooksA });
		servers.push(serverA);

		// A second server in the same process activates its own platform wrap
		// without retiring serverA's process-wide lifecycle generation.
		serverB = await createTestServer({
			handler: {
				init(ctx) { _activateDerived(ctx.platform); },
				open(ws, { platform }) { platform.subscribe(ws, topic); }
			}
		});
		servers.push(serverB);

		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.symbol,
			transform: (d) => ({ symbol: d.symbol, price: d.price })
		})));
		__registerEffect(`cluster/effect-${id}`, live.effect([topic], (event, data, platform) => {
			const who = (platform === serverA.platform || serverA.platform.isPrototypeOf(platform))
				? 'A'
				: ((platform === serverB.platform || serverB.platform.isPrototypeOf(platform)) ? 'B' : 'other');
			effectCalls.push({ who, event, data });
		}));
		__registerAggregate(`cluster/agg-${id}`, live.aggregate(topic, {
			count: { init: () => 0, reduce: (n, _ev, d) => { aggCalls.push(d); return n + 1; } }
		}, { topic: `cluster-agg-${id}` }));
		__registerWebhookOut(`cluster/wh-${id}`, live.webhooks.outbound([topic], {
			url: `http://127.0.0.1:${port}/hook`,
			urlMode: 'off'
		}));
		__register(writeRoute, live.public(live((ctx, item, mode) => {
			if (mode === 'batch') return ctx.batch([{ topic, event: 'set', data: item }]);
			if (mode === 'publishBatched') return ctx.publishBatched([{ topic, event: 'set', data: item }]);
			return ctx.publish(topic, 'set', item);
		})));

		for (let i = 0; i < viewersA; i++) {
			const c = await openSocket(serverA.wsUrl);
			await rpcCall(c, streamRoute, [], true);
		}
		const bSockets = [];
		for (let i = 0; i < viewersB; i++) {
			const c = await openSocket(serverB.wsUrl);
			bSockets.push(c);
		}
		if (viewersB > 0) await waitFor(() => serverB.platform.subscribers(topic) === viewersB, 'server B viewers');

		const pubA = await openSocket(serverA.wsUrl);
		await rpcCall(pubA, writeRoute, [{ symbol: 'BTC', price: 50000 }, 'publish']);
		await rpcCall(pubA, writeRoute, [{ symbol: 'BTC', price: 51000 }, 'batch']);
		await rpcCall(pubA, writeRoute, [{ symbol: 'BTC', price: 52000 }, 'publishBatched']);

		// 3 publishes on A -> 3 local fires on A + 3 received fires on B = 6 total.
		await waitFor(() => effectCalls.length === 6, 'effect fired on both instances');
		await waitFor(() => hookServer.received.length === 6, 'webhook fired on both instances');
		if (viewersB > 0) {
			for (const c of bSockets) {
				await waitFor(() => c.frames.some((f) => f.topic === topic), 'viewer B received coalesced frame');
			}
		}
		await new Promise((r) => setTimeout(r, 30));

		expect(effectCalls.filter((e) => e.who === 'A').map((e) => e.data.price)).toEqual([50000, 51000, 52000]);
		expect(effectCalls.filter((e) => e.who === 'B').map((e) => e.data.price)).toEqual([50000, 51000, 52000]);
		expect(aggCalls).toHaveLength(6);
		expect(hookServer.received).toHaveLength(6);
	});

	class Account {
		#cents = 5;
		name = 'ada';
		passwordHash = 'secret';
		get cents() { return this.#cents; }
		toJSON() { return { name: this.name, cents: this.#cents }; }
	}

	it.each(['publish', 'batch'])('gives watchers the published object and a slow viewer its own copy: %s', async (how) => {
		const id = ++seq;
		const topic = 'slow-' + id;
		const frames = [], relayed = [], seen = [];
		setBus({ wrap: (platform) => Object.assign(Object.create(platform), { relayCoalesced(_topic, _event, data) { relayed.push(data); return true; } }) });
		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		const hookServer = makeWebhookReceiver();
		const port = await hookServer.listen();
		httpServers.push(hookServer);
		// A socket that is behind keeps the object and serializes it when it drains.
		server.platform.sendCoalesced = (_ws, frame) => { frames.push(frame); };
		let publish;
		__register('slow/view-' + id, live.public(live.stream(topic, () => null, { merge: 'set', coalesceBy: (d) => d.k })));
		__register('slow/write-' + id, live.public(live((ctx) => {
			publish = how === 'batch' ? (topic, event, data) => ctx.batch([{ topic, event, data }]) : ctx.publish;
		})));
		__registerEffect('slow/effect-' + id, live.effect([topic], (_event, data) => {
			seen.push(data);
			data.customerEmail = 'private@example.com';
		}));
		__registerWebhookOut('slow/hook-' + id, live.webhooks.outbound([topic], { url: `http://127.0.0.1:${port}/`, urlMode: 'off' }));
		const viewer = await openSocket(server.wsUrl);
		await rpcCall(viewer, 'slow/write-' + id);
		const sent = { k: 'a', by: { name: 'ada', cents: 5 } };
		for (const viewers of [0, 1]) {
			if (viewers) await rpcCall(viewer, 'slow/view-' + id, [], true);
			const by = new Account();
			publish(topic, 'set', { k: 'a', by });
			await waitFor(() => seen.length === viewers + 1 && hookServer.received.length === viewers + 1, 'the watchers');
			expect(seen[viewers].by).toBe(by);
			expect(hookServer.received[viewers].data.by).toEqual(sent.by);
			expect(frames).toHaveLength(viewers);
		}
		expect(frames[0].data).toEqual(sent);
		expect(relayed).toEqual([sent, sent]);
		// A bus hands the object it gave to its sockets.
		const received = { k: 'a' };
		server.platform[RECEIVED_COALESCED](topic, 'set', received);
		await waitFor(() => seen.length === 3, 'the effect for the received value');
		expect(received).toEqual({ k: 'a' });
	});

	it('runs watchers for a value that a slow viewer cannot get', async () => {
		const id = ++seq;
		const topic = 'refused-' + id;
		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		server.platform.sendCoalesced = () => {};
		const seen = [];
		let publish;
		__register('refused/view-' + id, live.public(live.stream(topic, () => null, { merge: 'set', coalesceBy: () => 'k' })));
		__register('refused/write-' + id, live.public(live((ctx) => { publish = ctx.publish; })));
		__registerEffect('refused/effect-' + id, live.effect([topic], (_event, data) => { seen.push(data); }));
		const viewer = await openSocket(server.wsUrl);
		await rpcCall(viewer, 'refused/view-' + id, [], true);
		await rpcCall(viewer, 'refused/write-' + id);
		const value = { big: 1n };
		publish(topic, 'set', value);
		await waitFor(() => seen.length === 1, 'the effect');
		expect(seen[0]).toBe(value);
	});

	it('keeps the errors of a watcher away from the bus', async () => {
		const id = ++seq;
		const topic = `received-${id}`;
		const seen = [];
		const failures = [];
		setOperationalEventSink((ev) => { if (ev.event === 'reactive.watcher.failed') failures.push(ev); });
		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		__registerEffect(`received/eff-${id}`, live.effect([topic], (_event, data) => { seen.push(data); }));
		__registerAggregate(`received/agg-${id}`, live.aggregate(topic, {
			n: { init: () => 0, reduce: () => { throw new Error('reducer'); } }
		}, { topic: `received-agg-${id}` }));
		expect(() => server.platform[RECEIVED_COALESCED](topic, 'set', 1)).not.toThrow();
		await waitFor(() => seen.length === 1, 'effect');
		expect(failures).toHaveLength(1);
	});

	it.each(['publish', 'publishBatched', 'received'])('keeps a value for a live module that is still loading (%s)', async (method) => {
		const id = ++seq;
		const topic = `early-${id}`;
		const seen = [];
		const hooks = realtime();
		const server = await createTestServer({ handler: hooks });
		servers.push(server);
		__register(`early/stream-${id}`, live.public(live.stream(topic, () => null, { merge: 'set', coalesceBy: (d) => d.k })));
		__register(`early/write-${id}`, live.public(live((ctx, item) => {
			if (method === 'publishBatched') return ctx.publishBatched([{ topic, event: 'set', data: item }]);
			return ctx.publish(topic, 'set', item);
		})));
		const viewer = await openSocket(server.wsUrl);
		await rpcCall(viewer, `early/stream-${id}`, [], true);
		const load = Promise.withResolvers();
		__registerEffect(`early/eff-${id}`, Object.assign(() => load.promise, { __lazy: true }));
		if (method === 'received') server.platform[RECEIVED_COALESCED](topic, 'set', { k: 'a', v: 1 });
		else {
			// A call waits for the modules, so publish as code outside of one does.
			_getCtxHelpers(server.platform)[method === 'publish' ? 'publish' : 'publishBatched'](...(method === 'publish'
				? [topic, 'set', { k: 'a', v: 1 }]
				: [[{ topic, event: 'set', data: { k: 'a', v: 1 } }]]));
		}
		load.resolve(live.effect([topic], (_event, data) => { seen.push(data.v); }));
		await waitFor(() => seen.length === 1, 'effect of a late module');
		expect(seen).toEqual([1]);
	});

	it('cuts a loop of an effect that publishes its own coalesced topic', async () => {
		const id = ++seq;
		const topic = `loop-${id}`;
		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		__register(`loop/stream-${id}`, live.public(live.stream(topic, () => null, { merge: 'set', coalesceBy: (d) => d.k })));
		const viewer = await openSocket(server.wsUrl);
		await rpcCall(viewer, `loop/stream-${id}`, [], true);
		const { publish } = _getCtxHelpers(server.platform);
		let runs = 0;
		__registerEffect(`loop/eff-${id}`, live.effect([topic], async () => {
			if (++runs > 40) return;
			await null;
			publish(topic, 'set', { k: 'a', runs });
		}));
		publish(topic, 'set', { k: 'a', runs });
		await new Promise((r) => setTimeout(r, 100));
		expect(runs).toBe(9);
	});

	it('runs watchers once when a value is not relayed as a coalesced one', async () => {
		const id = ++seq;
		const streamRoute = `fallback/stream-${id}`;
		const writeRoute = `fallback/write-${id}`;

		const fallbackTopic = `fallback-${id}`;
		const fallbackSeen = [];
		setBus({
			wrap(surrogate) {
				return {
					publish(t, ev, data, opts) { return surrogate.publish(t, ev, data, opts); },
					relayCoalesced() { return false; }
				};
			}
		});
		const hooks = realtime();
		const server = await createTestServer({ handler: hooks });
		servers.push(server);

		__register(streamRoute, live.public(live.stream(fallbackTopic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.k
		})));
		__registerEffect(`fallback/eff-${id}`, live.effect([fallbackTopic], (ev, data) => {
			fallbackSeen.push({ ev, data });
		}));
		__register(writeRoute, live.public(live((ctx, item, opts, mode) => {
			if (mode === 'batch') return ctx.batch([{ topic: fallbackTopic, event: 'set', data: item, options: opts }]);
			return ctx.publish(fallbackTopic, 'set', item, opts);
		})));

		const pub = await openSocket(server.wsUrl);
		// 0 viewers + relayCoalesced() === false fallback to plain publish/batch.
		await rpcCall(pub, writeRoute, [{ k: 'a', v: 1 }, undefined, 'publish']);
		await rpcCall(pub, writeRoute, [{ k: 'a', v: 2 }, { relay: false }, 'publish']);
		await rpcCall(pub, writeRoute, [{ k: 'a', v: 3 }, undefined, 'batch']);
		// 1 viewer + relay: false uses local sendCoalesced without relay.
		const viewer = await openSocket(server.wsUrl);
		await rpcCall(viewer, streamRoute, [], true);
		await rpcCall(pub, writeRoute, [{ k: 'a', v: 4 }, { relay: false }, 'publish']);

		await waitFor(() => fallbackSeen.length === 4, 'all four fallback/local publishes fired');
		await new Promise((r) => setTimeout(r, 40));
		expect(fallbackSeen.map((e) => e.data.v)).toEqual([1, 2, 3, 4]);
	});
});
