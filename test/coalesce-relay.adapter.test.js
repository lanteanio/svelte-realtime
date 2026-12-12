import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live,
	realtime,
	setBus,
	__register,
	_prepareHmr,
	_resetCoalesceRegistry,
	_resetTransformRegistry,
	_resetRedactRegistry,
	_resetReplayRouting
} from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { mockPlatformContractWithout } from './helpers/mock-platform.js';

let seq = 0;

function deferred() {
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	return { promise, resolve };
}

describe('two-worker coalesced relay against real adapter relayCoalesced', () => {
	const servers = [];
	const sockets = [];
	const timers = [];

	afterEach(async () => {
		setBus(null);
		for (const t of timers.splice(0)) clearTimeout(t);
		for (const ws of sockets.splice(0)) {
			if (ws.readyState !== WebSocket.CLOSED) ws.close();
		}
		for (const srv of servers.splice(0)) {
			await srv.close();
		}
		_prepareHmr();
		_resetCoalesceRegistry();
		_resetTransformRegistry();
		_resetRedactRegistry();
		_resetReplayRouting();
		_resetTenantResolver();
	});

	const waitFor = async (pred, label = 'condition') => {
		const end = Date.now() + 1500;
		while (!pred()) {
			if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
			await new Promise((r) => setTimeout(r, 5));
		}
	};

	async function startTwoWorkers({ tenant, workerBTopics = [], omitted, exposed = false, nativePublish = true } = {}) {
		let workerA;
		let workerB;
		const forwardedFromA = [];
		const forwardedFromB = [];

		// Mirror production worker relay: frames published on one worker are
		// forwarded asynchronously to sibling workers and never echoed locally.
		const relayFromA = (frame) => {
			forwardedFromA.push(frame);
			timers.push(setTimeout(() => workerB?.platform.__relayReceive(frame), 0));
		};
		const relayFromB = (frame) => {
			forwardedFromB.push(frame);
			timers.push(setTimeout(() => workerA?.platform.__relayReceive(frame), 0));
		};

		// A partial worker may still expose a method outside its declared surface.
		const hooks = realtime({
			tenant,
			platformContract: omitted ? mockPlatformContractWithout(omitted) : undefined
		});
		workerA = await createTestServer({
			...(nativePublish ? { __onPublish: relayFromA } : {}),
			handler: {
				...hooks,
				...(!omitted || exposed ? {} : {
					init(ctx) {
						delete ctx.platform[omitted];
						return hooks.init(ctx);
					}
				}),
				upgrade(req) {
					const u = new URL(req.url, 'http://localhost');
					return {
						id: u.searchParams.get('id') || 'user-a',
						org: u.searchParams.get('org') || null
					};
				}
			}
		});
		servers.push(workerA);

		workerB = await createTestServer({
			__onPublish: relayFromB,
			handler: {
				upgrade(req) {
					const u = new URL(req.url, 'http://localhost');
					return {
						id: u.searchParams.get('id') || 'user-b',
						org: u.searchParams.get('org') || null,
						topics: u.searchParams.getAll('topic')
					};
				},
				open(ws, { platform }) {
					const ud = ws.getUserData();
					const list = ud.topics && ud.topics.length > 0 ? ud.topics : workerBTopics;
					for (const t of list) platform.subscribe(ws, t);
				}
			}
		});
		servers.push(workerB);

		return { workerA, workerB, forwardedFromA, forwardedFromB };
	}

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
		expect(reply.data.ok).toBe(true);
		return reply.data;
	}

	it.each(['publish', 'batch', 'publishBatched'])(
		'delivers coalesced updates to worker B while worker A has a local subscriber without double-delivering (%s)',
		async (method) => {
			const id = ++seq;
			const topic = `quotes-${id}`;
			const streamRoute = `market/stream-${id}`;
			const writeRoute = `market/write-${id}`;

			const { workerA, workerB, forwardedFromA } = await startTwoWorkers({ workerBTopics: [topic] });
			const sendSpyA = vi.spyOn(workerA.platform, 'sendCoalesced');
			const relaySpyA = vi.spyOn(workerA.platform, 'relayCoalesced');
			const sendSpyB = vi.spyOn(workerB.platform, 'sendCoalesced');

			__register(streamRoute, live.public(live.stream(topic, () => null, {
				merge: 'set',
				coalesceBy: (d) => d.symbol,
				transform: (d) => ({ price: d.price, ssn: d.ssn }),
				piiRedact: { fields: { ssn: 'omit' } }
			})));
			__register(writeRoute, live.public(live((ctx, item) => {
				if (method === 'publish') return ctx.publish(topic, 'set', item);
				if (method === 'batch') return ctx.batch([{ topic, event: 'set', data: item }]);
				return ctx.publishBatched([{ topic, event: 'set', data: item }]);
			})));

			const clientA = await openSocket(`${workerA.wsUrl}?id=sub-a`);
			const clientB = await openSocket(`${workerB.wsUrl}?id=sub-b`);
			await rpcCall(clientA, streamRoute, [], true);
			await waitFor(() => workerB.platform.subscribers(topic) === 1, 'worker B subscriber');

			clientA.frames.length = 0;
			clientB.frames.length = 0;

			const reply = await rpcCall(clientA, writeRoute, [{ symbol: 'AAPL', price: 215, ssn: '123-45-6789' }]);
			if (method === 'publish') expect(reply.data).toBe(true);

			await waitFor(() => clientA.frames.some((f) => f.topic === topic), 'client A frame');
			await waitFor(() => clientB.frames.some((f) => f.topic === topic), 'client B frame');
			await new Promise((r) => setTimeout(r, 30));

			const deliveredA = clientA.frames.filter((f) => f.topic === topic);
			const deliveredB = clientB.frames.filter((f) => f.topic === topic);
			expect(deliveredA).toEqual([{ topic, event: 'set', data: { price: 215 } }]);
			expect(deliveredB).toEqual([{ topic, event: 'set', data: { price: 215 } }]);

			expect(sendSpyA).toHaveBeenCalledTimes(1);
			expect(relaySpyA).toHaveBeenCalledTimes(1);
			expect(relaySpyA).toHaveBeenCalledWith(topic, 'set', { price: 215 }, 'AAPL');
			expect(relaySpyA.mock.results[0].value).toBe(true);
			expect(sendSpyB).toHaveBeenCalledTimes(1);
			expect(sendSpyB.mock.calls[0][1]).toEqual({
				key: `${topic}\0AAPL`,
				topic,
				event: 'set',
				data: { price: 215 }
			});
			expect(forwardedFromA.filter((f) => f.kind === 'coalesced')).toHaveLength(1);
		}
	);

	it.each(['publish', 'batch', 'publishBatched'].flatMap(method => [
		[method, false, 'relayCoalesced', false],
		[method, true, 'relayCoalesced', false],
		[method, false, 'relayCoalesced', true],
		[method, true, 'relayCoalesced', true],
		[method, false, 'sendCoalesced', false],
		[method, true, 'sendCoalesced', false],
		[method, false, 'sendCoalesced', true]
	]))('falls back to ordinary fan-out across both workers (%s, bus=%s, omitted=%s, exposed=%s)', async (method, withBus, omitted, exposed) => {
		const topic = 'fallback-quotes-' + ++seq;
		const streamRoute = topic + '/stream';
		const writeRoute = topic + '/write';
		const { workerA, workerB, forwardedFromA } = await startTwoWorkers({
			workerBTopics: [topic],
			omitted, exposed,
			nativePublish: !withBus
		});
		const busPublishes = [];
		if (withBus) setBus({
			wrap(platform) {
				return {
					publish(name, event, data, options) {
						if (options?.relay !== false) {
							busPublishes.push(name);
							timers.push(setTimeout(() => workerB.platform.publish(name, event, data, { relay: false }), 0));
						}
						return platform.publish(name, event, data, { ...options, relay: false });
					}
				};
			}
		});
		const sendCoalesced = workerA.platform.sendCoalesced && vi.spyOn(workerA.platform, 'sendCoalesced');
		const excluded = exposed && (omitted === 'sendCoalesced' ? sendCoalesced : vi.spyOn(workerA.platform, omitted));
		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: item => item.symbol,
			transform: item => ({ price: item.price })
		})));
		__register(writeRoute, live.public(live((ctx, item, relay) => {
			const options = { relay };
			if (method === 'publish') return ctx.publish(topic, 'set', item, options);
			return ctx[method]([{ topic, event: 'set', data: item, options }]);
		})));
		const clientA = await openSocket(workerA.wsUrl);
		const clientB = await openSocket(workerB.wsUrl);
		await rpcCall(clientA, streamRoute, [], true);
		await waitFor(() => workerB.platform.subscribers(topic) === 1, 'worker B subscriber');

		await rpcCall(clientA, writeRoute, [{ symbol: 'AAPL', price: 215 }, true]);
		const delivered = client => client.frames.filter(frame => frame.topic === topic);
		await waitFor(() => delivered(clientB).length > 0, 'fallback relay frame');
		expect(delivered(clientA).map(frame => frame.data)).toEqual([{ price: 215 }]);
		expect(delivered(clientB).map(frame => frame.data)).toEqual([{ price: 215 }]);
		if (sendCoalesced) expect(sendCoalesced).not.toHaveBeenCalled();
		expect(busPublishes).toEqual(withBus ? [topic] : []);
		const forwarded = forwardedFromA.length;

		await rpcCall(clientA, writeRoute, [{ symbol: 'AAPL', price: 216 }, false]);
		await waitFor(() => delivered(clientA).length === 2, 'local-only frame');
		expect(delivered(clientA)[1].data).toEqual({ price: 216 });
		if (omitted !== 'sendCoalesced') expect(sendCoalesced).toHaveBeenCalledOnce();
		if (excluded) expect(excluded).not.toHaveBeenCalled();
		expect(busPublishes).toEqual(withBus ? [topic] : []);
		expect(forwardedFromA).toHaveLength(forwarded);
		expect(delivered(clientB)).toHaveLength(1);
	});

	it('re-coalesces bursts on worker B behind backpressure while worker A also has a local subscriber', async () => {
		const id = ++seq;
		const topic = `ticker-${id}`;
		const streamRoute = `ticker/stream-${id}`;
		const burstRoute = `ticker/burst-${id}`;

		const { workerA, workerB } = await startTwoWorkers({ workerBTopics: [topic] });

		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.symbol,
			transform: (d) => ({ symbol: d.symbol, price: d.price })
		})));
		__register(burstRoute, live.public(live((ctx, items) => {
			for (const item of items) ctx.publish(topic, 'set', item);
			return items.length;
		})));

		const clientA = await openSocket(`${workerA.wsUrl}?id=sub-a`);
		const clientB = await openSocket(`${workerB.wsUrl}?id=sub-b`);
		await rpcCall(clientA, streamRoute, [], true);
		await waitFor(() => workerB.platform.subscribers(topic) === 1, 'worker B subscriber');

		// Hold the first outbound application frame on worker B so subsequent
		// relayed coalesced values overwrite in place under topic + NUL + key.
		const gate = deferred();
		let heldOnce = false;
		workerB.platform.authorizeDelivery(() => {
			if (!heldOnce) {
				heldOnce = true;
				return gate.promise.then(() => true);
			}
			return true;
		});

		clientA.frames.length = 0;
		clientB.frames.length = 0;

		await rpcCall(clientA, burstRoute, [[
			{ symbol: 'A', price: 1 },
			{ symbol: 'A', price: 2 },
			{ symbol: 'A', price: 3 },
			{ symbol: 'A', price: 4 },
			{ symbol: 'B', price: 10 },
			{ symbol: 'B', price: 20 },
			{ symbol: 'A', price: 5 },
			{ symbol: 'B', price: 30 }
		]]);

		// Let all 8 relayed frames arrive at worker B while frame 1 is held.
		await waitFor(() => heldOnce, 'worker B hold engaged');
		await new Promise((r) => setTimeout(r, 30));

		expect(clientB.frames.filter((f) => f.topic === topic)).toEqual([]);

		gate.resolve();

		await waitFor(() => {
			const bUpdates = clientB.frames.filter((f) => f.topic === topic);
			return bUpdates.some((f) => f.data.symbol === 'A' && f.data.price === 5)
				&& bUpdates.some((f) => f.data.symbol === 'B' && f.data.price === 30);
		}, 'coalesced latest values on worker B');
		await new Promise((r) => setTimeout(r, 30));

		const bUpdates = clientB.frames.filter((f) => f.topic === topic).map((f) => f.data);
		// First frame triggered the hold; intermediate overwrites (2, 3, 4 and 10, 20)
		// were replaced in place so only the latest value per key drained.
		expect(bUpdates).toEqual([
			{ symbol: 'A', price: 1 },
			{ symbol: 'A', price: 5 },
			{ symbol: 'B', price: 30 }
		]);

		// Worker A's local subscriber received the updates directly without double-delivery.
		await waitFor(() => clientA.frames.filter((f) => f.topic === topic).length === 8, 'client A frames');
		const aUpdates = clientA.frames.filter((f) => f.topic === topic).map((f) => f.data);
		expect(aUpdates).toHaveLength(8);
		expect(aUpdates.at(-2)).toEqual({ symbol: 'A', price: 5 });
		expect(aUpdates.at(-1)).toEqual({ symbol: 'B', price: 30 });
	});

	it('continues relaying coalesced updates to worker B with zero local subscribers and after last local disconnect', async () => {
		const id = ++seq;
		const topic = `depth-${id}`;
		const streamRoute = `depth/stream-${id}`;
		const writeRoute = `depth/write-${id}`;

		const { workerA, workerB } = await startTwoWorkers({ workerBTopics: [topic] });
		const sendSpyA = vi.spyOn(workerA.platform, 'sendCoalesced');

		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.level,
			transform: (d) => ({ bid: d.bid })
		})));
		__register(writeRoute, live.public(live((ctx, item) => ctx.publish(topic, 'set', item))));

		const publisherA = await openSocket(`${workerA.wsUrl}?id=pub-a`);
		const clientB = await openSocket(`${workerB.wsUrl}?id=sub-b`);
		await waitFor(() => workerB.platform.subscribers(topic) === 1, 'worker B subscriber');

		// 1. Before any local subscriber exists on worker A.
		await rpcCall(publisherA, writeRoute, [{ level: 0, bid: 100 }]);
		await waitFor(() => clientB.frames.some((f) => f.topic === topic && f.data.bid === 100), 'worker B zero-local delivery');
		expect(sendSpyA).not.toHaveBeenCalled();

		// 2. Local subscriber joins worker A, receives an update, then disconnects.
		const clientA = await openSocket(`${workerA.wsUrl}?id=sub-a`);
		await rpcCall(clientA, streamRoute, [], true);
		await rpcCall(publisherA, writeRoute, [{ level: 0, bid: 101 }]);
		await waitFor(() => clientA.frames.some((f) => f.topic === topic && f.data.bid === 101), 'worker A local delivery');
		await waitFor(() => clientB.frames.some((f) => f.topic === topic && f.data.bid === 101), 'worker B with-local delivery');
		expect(sendSpyA).toHaveBeenCalledTimes(1);

		clientA.ws.close();
		await waitFor(() => workerA.platform.subscribers(topic) === 0, 'worker A subscriber closed');

		// 3. After last local subscriber disconnects, worker B still receives coalesced updates.
		await rpcCall(publisherA, writeRoute, [{ level: 0, bid: 102 }]);
		await waitFor(() => clientB.frames.some((f) => f.topic === topic && f.data.bid === 102), 'worker B post-disconnect delivery');
		expect(sendSpyA).toHaveBeenCalledTimes(1);
		expect(clientB.frames.filter((f) => f.topic === topic).map((f) => f.data)).toEqual([
			{ bid: 100 },
			{ bid: 101 },
			{ bid: 102 }
		]);
	});

	it('isolates tenant-scoped coalesced relays across workers', async () => {
		const id = ++seq;
		const logicalTopic = `prices-${id}`;
		const streamRoute = `tenant/stream-${id}`;
		const writeRoute = `tenant/write-${id}`;
		const acmeWire = `@t/acme/${logicalTopic}`;
		const betaWire = `@t/beta/${logicalTopic}`;

		const { workerA, workerB } = await startTwoWorkers({ tenant: (user) => user?.org ?? null });

		__register(streamRoute, live.stream(logicalTopic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.id,
			transform: (d) => ({ price: d.price })
		}));
		__register(writeRoute, live((ctx, item) => ctx.publish(logicalTopic, 'set', item)));

		const clientA = await openSocket(`${workerA.wsUrl}?id=a1&org=acme`);
		const clientBAcme = await openSocket(`${workerB.wsUrl}?id=b1&org=acme&topic=${encodeURIComponent(acmeWire)}`);
		const clientBBeta = await openSocket(`${workerB.wsUrl}?id=b2&org=beta&topic=${encodeURIComponent(betaWire)}`);
		await rpcCall(clientA, streamRoute, [], true);
		await waitFor(() => workerB.platform.subscribers(acmeWire) === 1 && workerB.platform.subscribers(betaWire) === 1, 'tenant subscribers');

		clientA.frames.length = 0;
		clientBAcme.frames.length = 0;
		clientBBeta.frames.length = 0;

		await rpcCall(clientA, writeRoute, [{ id: 'x', price: 42 }]);
		await waitFor(() => clientA.frames.some((f) => f.topic === acmeWire), 'acme worker A');
		await waitFor(() => clientBAcme.frames.some((f) => f.topic === acmeWire), 'acme worker B');
		await new Promise((r) => setTimeout(r, 30));

		expect(clientA.frames.filter((f) => f.topic === acmeWire)).toEqual([
			{ topic: acmeWire, event: 'set', data: { price: 42 } }
		]);
		expect(clientBAcme.frames.filter((f) => f.topic === acmeWire)).toEqual([
			{ topic: acmeWire, event: 'set', data: { price: 42 } }
		]);
		expect(clientBBeta.frames.filter((f) => f.topic === betaWire || f.topic === acmeWire)).toEqual([]);
	});

	it('matches local sendCoalesced keys with relayed keys including null, undefined, and zero', async () => {
		const id = ++seq;
		const topic = `keymatch-${id}`;
		const streamRoute = `keymatch/stream-${id}`;
		const writeRoute = `keymatch/write-${id}`;

		const { workerA, workerB } = await startTwoWorkers();
		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.k
		})));
		__register(writeRoute, live.public(live((ctx, item) => ctx.publish(topic, 'set', item))));

		const clientA = await openSocket(`${workerA.wsUrl}?id=sub-a`);
		const publisherA = await openSocket(`${workerA.wsUrl}?id=pub-a`);
		await rpcCall(clientA, streamRoute, [], true);

		// Hold outbound frames for sub-a on worker A so a local coalesced write
		// and a sibling relayCoalesced write for the same key merge onto one slot.
		const gate = deferred();
		let held = false;
		workerA.platform.authorizeDelivery((userData) => {
			if (userData?.id === 'sub-a' && !held) {
				held = true;
				return gate.promise.then(() => true);
			}
			return true;
		});

		clientA.frames.length = 0;

		// Trigger hold on key 0, queue a local overwrite for key 0 and null/undefined,
		// then have worker B relay newer values for key 0 and null.
		await rpcCall(publisherA, writeRoute, [{ k: 0, v: 'first' }]);
		await waitFor(() => held, 'worker A hold');
		await rpcCall(publisherA, writeRoute, [{ k: 0, v: 'local-stale' }]);
		await rpcCall(publisherA, writeRoute, [{ k: undefined, v: 'undef-stale' }]);

		expect(workerB.platform.relayCoalesced(topic, 'set', { k: 0, v: 'remote-latest' }, 0)).toBe(true);
		expect(workerB.platform.relayCoalesced(topic, 'set', { k: null, v: 'null-latest' }, null)).toBe(true);
		await new Promise((r) => setTimeout(r, 30));

		gate.resolve();

		await waitFor(() => {
			const updates = clientA.frames.filter((f) => f.topic === topic);
			return updates.some((f) => f.data.v === 'remote-latest')
				&& updates.some((f) => f.data.v === 'null-latest');
		}, 'merged local and relayed coalesced frames');
		await new Promise((r) => setTimeout(r, 30));

		const values = clientA.frames.filter((f) => f.topic === topic).map((f) => f.data.v);
		expect(values).toEqual(['first', 'remote-latest', 'null-latest']);
	});

	it('does not double-deliver locally on a single-process server where relayCoalesced returns false', async () => {
		const id = ++seq;
		const topic = `single-${id}`;
		const streamRoute = `single/stream-${id}`;
		const writeRoute = `single/write-${id}`;

		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		const relaySpy = vi.spyOn(server.platform, 'relayCoalesced');
		const publishSpy = vi.spyOn(server.platform, 'publish');

		__register(streamRoute, live.public(live.stream(topic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.id
		})));
		__register(writeRoute, live.public(live((ctx, item) => ctx.publish(topic, 'set', item))));

		const client = await openSocket(server.wsUrl);
		await rpcCall(client, streamRoute, [], true);
		client.frames.length = 0;

		await rpcCall(client, writeRoute, [{ id: 'one', price: 9 }]);
		await waitFor(() => client.frames.some((f) => f.topic === topic), 'single-process coalesced frame');
		await new Promise((r) => setTimeout(r, 30));

		expect(client.frames.filter((f) => f.topic === topic)).toEqual([
			{ topic, event: 'set', data: { id: 'one', price: 9 } }
		]);
		expect(relaySpy).toHaveBeenCalledTimes(1);
		expect(relaySpy.mock.results[0].value).toBe(false);
		expect(publishSpy).not.toHaveBeenCalledWith(topic, expect.anything(), expect.anything(), expect.anything());
	});

	it('relays literal-prefix dynamic factory coalesced topics across workers without claiming static siblings', async () => {
		const id = ++seq;
		const dynTopic = `roomquotes-${id}:desk1`;
		const staticTopic = `roomquotes-${id}:summary`;
		const dynRoute = `dyn/quotes-${id}`;
		const staticRoute = `dyn/summary-${id}`;
		const writeRoute = `dyn/write-${id}`;

		const { workerA, workerB, forwardedFromA } = await startTwoWorkers({
			workerBTopics: [dynTopic, staticTopic]
		});
		const relaySpyA = vi.spyOn(workerA.platform, 'relayCoalesced');

		__register(dynRoute, live.public(live.stream((_ctx, desk) => `roomquotes-${id}:${desk}`, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.symbol,
			transform: (d) => ({ price: d.price })
		})));
		__register(staticRoute, live.public(live.stream(staticTopic, () => null, { merge: 'set' })));
		__register(writeRoute, live.public(live((ctx, topic, item) => ctx.publish(topic, 'set', item))));

		const publisherA = await openSocket(`${workerA.wsUrl}?id=pub-a`);
		const clientB = await openSocket(`${workerB.wsUrl}?id=sub-b`);
		await waitFor(() =>
			workerB.platform.subscribers(dynTopic) === 1 && workerB.platform.subscribers(staticTopic) === 1,
			'worker B dynamic and static subscribers'
		);

		// Zero local subscribers on worker A: dynamic topic relays coalesced, static sibling publishes plainly.
		await rpcCall(publisherA, writeRoute, [dynTopic, { symbol: 'BTC', price: 100 }]);
		await rpcCall(publisherA, writeRoute, [staticTopic, { total: 5 }]);
		await waitFor(() =>
			clientB.frames.some((f) => f.topic === dynTopic && f.data.price === 100)
			&& clientB.frames.some((f) => f.topic === staticTopic && f.data.total === 5),
			'worker B dynamic + static zero-local delivery'
		);
		expect(relaySpyA).toHaveBeenCalledTimes(1);
		expect(relaySpyA).toHaveBeenCalledWith(dynTopic, 'set', { price: 100 }, 'BTC');

		// Join a local subscriber on worker A: both workers receive the next update once.
		const clientA = await openSocket(`${workerA.wsUrl}?id=sub-a`);
		await rpcCall(clientA, dynRoute, ['desk1'], true);
		clientA.frames.length = 0;

		await rpcCall(publisherA, writeRoute, [dynTopic, { symbol: 'BTC', price: 101 }]);
		await waitFor(() => clientA.frames.some((f) => f.topic === dynTopic && f.data.price === 101), 'worker A dynamic local');
		await waitFor(() => clientB.frames.some((f) => f.topic === dynTopic && f.data.price === 101), 'worker B dynamic with local');
		await new Promise((r) => setTimeout(r, 30));

		expect(clientA.frames.filter((f) => f.topic === dynTopic)).toEqual([
			{ topic: dynTopic, event: 'set', data: { price: 101 } }
		]);
		expect(clientB.frames.filter((f) => f.topic === dynTopic).map((f) => f.data)).toEqual([
			{ price: 100 },
			{ price: 101 }
		]);
		expect(forwardedFromA.filter((f) => f.kind === 'coalesced' && f.topic === dynTopic)).toHaveLength(2);
	});

	it.each(['batch', 'publishBatched'])(
		'delivers mixed plain and coalesced %s entries to both workers without double-delivering',
		async (method) => {
			const id = ++seq;
			const plainTopic = `orders-${id}`;
			const coalTopic = `marks-${id}`;
			const plainRoute = `mixed/plain-${id}`;
			const coalRoute = `mixed/coal-${id}`;
			const writeRoute = `mixed/write-${id}`;

			const { workerA, workerB } = await startTwoWorkers({
				workerBTopics: [plainTopic, coalTopic]
			});
			const relaySpyA = vi.spyOn(workerA.platform, 'relayCoalesced');

			__register(plainRoute, live.public(live.stream(plainTopic, () => null, { merge: 'set' })));
			__register(coalRoute, live.public(live.stream(coalTopic, () => null, {
				merge: 'set',
				coalesceBy: (d) => d.id,
				transform: (d) => ({ mark: d.mark })
			})));
			__register(writeRoute, live.public(live((ctx) => {
				const entries = [
					{ topic: plainTopic, event: 'created', data: { orderId: 1 } },
					{ topic: coalTopic, event: 'set', data: { id: 'eth', mark: 3200 } },
					{ topic: plainTopic, event: 'created', data: { orderId: 2 } }
				];
				return method === 'batch' ? ctx.batch(entries) : ctx.publishBatched(entries);
			})));

			const clientA = await openSocket(`${workerA.wsUrl}?id=sub-a`);
			const clientB = await openSocket(`${workerB.wsUrl}?id=sub-b`);
			await rpcCall(clientA, plainRoute, [], true);
			await rpcCall(clientA, coalRoute, [], true);
			await waitFor(() =>
				workerB.platform.subscribers(plainTopic) === 1 && workerB.platform.subscribers(coalTopic) === 1,
				'worker B mixed subscribers'
			);

			clientA.frames.length = 0;
			clientB.frames.length = 0;

			await rpcCall(clientA, writeRoute);
			await waitFor(() =>
				clientA.frames.filter((f) => f.topic === plainTopic).length === 2
				&& clientA.frames.some((f) => f.topic === coalTopic),
				'worker A mixed delivery'
			);
			await waitFor(() =>
				clientB.frames.filter((f) => f.topic === plainTopic).length === 2
				&& clientB.frames.some((f) => f.topic === coalTopic),
				'worker B mixed delivery'
			);
			await new Promise((r) => setTimeout(r, 30));

			expect(clientA.frames.filter((f) => f.topic === plainTopic).map((f) => f.data)).toEqual([
				{ orderId: 1 },
				{ orderId: 2 }
			]);
			expect(clientA.frames.filter((f) => f.topic === coalTopic).map((f) => f.data)).toEqual([
				{ mark: 3200 }
			]);
			expect(clientB.frames.filter((f) => f.topic === plainTopic).map((f) => f.data)).toEqual([
				{ orderId: 1 },
				{ orderId: 2 }
			]);
			expect(clientB.frames.filter((f) => f.topic === coalTopic).map((f) => f.data)).toEqual([
				{ mark: 3200 }
			]);
			expect(relaySpyA).toHaveBeenCalledTimes(1);
			expect(relaySpyA).toHaveBeenCalledWith(coalTopic, 'set', { mark: 3200 }, 'eth');
		}
	);

	it.each([false, true])(
		'forwards platform.relayCoalesced through realtime({ bus }) with and without local subscribers (multiWorker=%s)',
		async (multiWorker) => {
			const id = ++seq;
			const topic = `bus-quotes-${id}`;
			const streamRoute = `bus/stream-${id}`;
			const writeRoute = `bus/write-${id}`;

			const busRelayed = [];
			const ipcForwarded = [];
			let busAccepts = true;
			const remotePod = await createTestServer({
				handler: {
					open(ws, { platform }) {
						platform.subscribe(ws, topic);
					}
				}
			});
			servers.push(remotePod);

			const bus = {
				wrap(surrogate) {
					return {
						...surrogate,
						publish(t, ev, data, opts) {
							return surrogate.publish(t, ev, data, opts);
						},
						relayCoalesced(t, ev, data, coalesceKey) {
							busRelayed.push({ topic: t, event: ev, data, coalesceKey });
							if (!busAccepts) return false;
							const key = coalesceKey == null ? '' : '' + coalesceKey;
							const frame = { kind: 'coalesced', topic: t, event: ev, key, json: JSON.stringify(data ?? null) };
							timers.push(setTimeout(() => remotePod.platform.__relayReceive(frame), 0));
							return true;
						}
					};
				}
			};

			const hooks = realtime({ bus });
			const podA = await createTestServer({
				...(multiWorker ? { __onPublish(frame) {
					ipcForwarded.push(frame);
					timers.push(setTimeout(() => remotePod.platform.__relayReceive(frame), 0));
				} } : {}),
				handler: hooks
			});
			servers.push(podA);

			__register(streamRoute, live.public(live.stream(topic, () => null, {
				merge: 'set',
				coalesceBy: (d) => d.symbol,
				transform: (d) => ({ price: d.price })
			})));
			__register(writeRoute, live.public(live((ctx, item, mode) => {
				if (mode === 'batch-local') return ctx.batch([{ topic, event: 'set', data: item, options: { relay: false } }]);
				return ctx.publish(topic, 'set', item, mode === 'local' ? { relay: false } : undefined);
			})));

			const publisherA = await openSocket(podA.wsUrl);
			const clientRemote = await openSocket(remotePod.wsUrl);
			await waitFor(() => remotePod.platform.subscribers(topic) === 1, 'remote pod subscriber');

			// 1. Zero local subscribers on pod A: relays coalesced over the bus to remote pod.
			const zeroReply = await rpcCall(publisherA, writeRoute, [{ symbol: 'SOL', price: 150 }]);
			expect(zeroReply.data).toBe(true);
			await waitFor(() => clientRemote.frames.some((f) => f.topic === topic && f.data.price === 150), 'remote zero-local');

			// 2. Local subscriber joins pod A: local gets sendCoalesced once, remote gets bus relay once,
			//    and multi-worker IPC is not double-invoked while the bus owns relayCoalesced.
			const clientA = await openSocket(podA.wsUrl);
			await rpcCall(clientA, streamRoute, [], true);
			clientA.frames.length = 0;

			const localReply = await rpcCall(publisherA, writeRoute, [{ symbol: 'SOL', price: 155 }]);
			expect(localReply.data).toBe(true);
			await waitFor(() => clientA.frames.some((f) => f.topic === topic && f.data.price === 155), 'pod A local');
			await waitFor(() => clientRemote.frames.some((f) => f.topic === topic && f.data.price === 155), 'remote with-local');
			await new Promise((r) => setTimeout(r, 30));

			expect(clientA.frames.filter((f) => f.topic === topic)).toEqual([
				{ topic, event: 'set', data: { price: 155 } }
			]);
			expect(clientRemote.frames.filter((f) => f.topic === topic).map((f) => f.data)).toEqual([
				{ price: 150 },
				{ price: 155 }
			]);
			expect(busRelayed).toEqual([
				{ topic, event: 'set', data: { price: 150 }, coalesceKey: 'SOL' },
				{ topic, event: 'set', data: { price: 155 }, coalesceKey: 'SOL' }
			]);
			expect(ipcForwarded.filter((f) => f.kind === 'coalesced')).toEqual([]);

			await rpcCall(publisherA, writeRoute, [{ symbol: 'SOL', price: 156 }, 'local']);
			await waitFor(() => clientA.frames.some(f => f.topic === topic && f.data.price === 156), 'single local-only event');
			await rpcCall(publisherA, writeRoute, [{ symbol: 'SOL', price: 157 }, 'batch-local']);
			await waitFor(() => clientA.frames.some(f => f.topic === topic && f.data.price === 157), 'batched local-only event');
			expect(busRelayed).toHaveLength(2);
			expect(ipcForwarded.filter(f => f.kind === 'coalesced')).toHaveLength(0);

			if (multiWorker) {
				busAccepts = false;
				await rpcCall(publisherA, writeRoute, [{ symbol: 'SOL', price: 158 }]);
				await waitFor(() => clientRemote.frames.some(f => f.topic === topic && f.data.price === 158), 'native relay after bus refusal');
				expect(busRelayed).toHaveLength(3);
				expect(ipcForwarded.filter(f => f.kind === 'coalesced')).toHaveLength(1);
				expect(clientA.frames.filter(f => f.topic === topic && f.data.price === 158)).toHaveLength(1);
			}

			setBus(null);
			await rpcCall(publisherA, writeRoute, [{ symbol: 'SOL', price: 160 }]);
			await waitFor(() => clientA.frames.some((f) => f.topic === topic && f.data.price === 160), 'pod A after setBus(null)');
			await new Promise((r) => setTimeout(r, 30));
			expect(busRelayed).toHaveLength(multiWorker ? 3 : 2);
			if (multiWorker) {
				expect(ipcForwarded.filter((f) => f.kind === 'coalesced')).toHaveLength(2);
			}
		}
	);

	it('flushes microtask-queued plain publishes before a subsequent coalesced ctx.publish', async () => {
		const id = ++seq;
		const plainTopic = `seq-plain-${id}`;
		const coalTopic = `seq-coal-${id}`;
		const plainRoute = `order/plain-${id}`;
		const coalRoute = `order/coal-${id}`;
		const writeRoute = `order/write-${id}`;

		const server = await createTestServer({ handler: realtime() });
		servers.push(server);

		__register(plainRoute, live.public(live.stream(plainTopic, () => null, { merge: 'set' })));
		__register(coalRoute, live.public(live.stream(coalTopic, () => null, {
			merge: 'set',
			coalesceBy: (d) => d.k
		})));
		__register(writeRoute, live.public(live((ctx) => {
			ctx.publish(plainTopic, 'step', { step: 1 });
			return ctx.publish(coalTopic, 'step', { k: 'a', step: 2 });
		})));

		const client = await openSocket(server.wsUrl);
		await rpcCall(client, plainRoute, [], true);
		await rpcCall(client, coalRoute, [], true);
		client.frames.length = 0;

		const reply = await rpcCall(client, writeRoute);
		expect(reply.data).toBe(true);
		await waitFor(() => client.frames.filter((f) => f.event === 'step').length === 2, 'ordered plain then coalesced');

		const steps = client.frames.filter((f) => f.event === 'step').map((f) => f.data.step);
		expect(steps).toEqual([1, 2]);
	});
});
