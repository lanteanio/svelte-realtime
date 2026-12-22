import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { live, realtime, createMessage, __register, __registerEffect, __registerDerived, __registerAggregate, _activateDerived, _resetAggregates, setBus } from '../src/server.js';
import { _clearEnumGatesForTests } from '../src/server/rooms-gate.js';

const servers = [];
const buses = [];

afterEach(async () => {
	await Promise.all(buses.splice(0).map(bus => bus.deactivate()));
	await Promise.all(servers.splice(0).map(server => server.close()));
	_clearEnumGatesForTests();
	_resetAggregates();
	setBus(null);
});

// Redis pub/sub and shard channels in memory. Both bus instances use their real
// package implementations; only the Redis connection is modelled.
function transport(kind) {
	const subscribers = new Set();
	const deliver = (channel, payload) => {
		const receivers = [...subscribers].filter(sub => sub.channels.has(channel));
		for (const sub of receivers) sub.emit(kind === 'sharded' ? 'smessage' : 'message', channel, payload);
		return receivers.length;
	};
	return {
		duplicate() {
			const sub = new EventEmitter();
			sub.channels = new Set();
			const add = async (...names) => names.forEach(name => sub.channels.add(name));
			const remove = async (name) => sub.channels.delete(name);
			if (kind === 'sharded') { sub.ssubscribe = add; sub.sunsubscribe = remove; } else { sub.subscribe = add; sub.unsubscribe = remove; }
			sub.disconnect = () => subscribers.delete(sub);
			sub.quit = async () => subscribers.delete(sub);
			subscribers.add(sub);
			return sub;
		},
		redis: {
			status: 'ready',
			info: async () => 'redis_version:7.2.0\r\n',
			publish: async (channel, payload) => deliver(channel, payload),
			pipeline() {
				const commands = [];
				const push = (channel, payload) => commands.push([channel, payload]);
				return { publish: push, spublish: push, async exec() { return commands.map(([channel, payload]) => [null, deliver(channel, payload)]); } };
			}
		}
	};
}

const createBus = (kind, client) => (kind === 'sharded' ? createShardedBus : createPubSubBus)(client, { platformContract: TEST_PLATFORM_CONTRACT });

let n = 0;

it('wraps every topic delivery method in the worker contracts', async () => {
	const server = await createTestServer({ handler: {} });
	servers.push(server);
	const { platform } = server;
	// Game, grant and wire methods send specialized payloads. Coalesced relay
	// forwards an already delivered event to peers.
	const separate = new Set(['publishGame', 'publishGrant', 'publishWire', 'publishWireBatch', 'relayCoalesced']);
	const names = new Set([PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT].flatMap(contract =>
		Object.keys(contract.members).filter(name => /^(deliver|publish|batch|relay)/.test(name) && !separate.has(name))));
	const original = new Map([...names].map(name => [name, platform[name]]));
	_activateDerived(platform);
	for (const [name, fn] of original) {
		expect(platform[name], name).toBeTypeOf('function');
		expect(platform[name], name).not.toBe(fn);
	}
});

for (const kind of ['pubsub', 'sharded']) {
	it.skipIf(!process.env.REDIS_URL)(`filters a received ${kind} batch per lobby viewer and notifies local observers once`, async () => {
		const id = ++n;
		const namespace = randomUUID();
		const clients = Array.from({ length: 2 }, () => createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false }));
		const [receiver, sender] = clients.map(client => kind === 'sharded'
			? createShardedBus(client, { channelPrefix: namespace + ':', platformContract: TEST_PLATFORM_CONTRACT })
			: createPubSubBus(client, { channel: namespace, platformContract: TEST_PLATFORM_CONTRACT }));
		const sockets = [];
		const room = live.room({
			topic: (_ctx, name) => 'game:' + name, topicArgs: 1, init: () => [],
			enumerable: (ctx, room) => ctx.user.id === 'host' || !room.meta.private
		});
		const path = 'lobby/game' + id;
		room.__setEnumId(path);
		__register(path + '/__rooms', room.__roomsStream, 'lobby');
		const topic = room.__roomsStream.__streamTopic;
		const effects = [], reductions = [], computations = [];
		__registerEffect(path + '/effect', live.effect([topic], (_event, room) => effects.push(room.topic)));
		__registerAggregate(path + '/count', live.aggregate(topic, {
			count: { init: () => 0, reduce(count, _event, room) { reductions.push(room.topic); return count + 1; } }
		}, { topic: 'counts:' + id, windows: { total: { type: 'lifetime' } } }));
		__registerDerived(path + '/derived', live.derived([topic], () => computations.push(reductions.at(-1))));
		let delivered, wrapped;
		try {
			const hooks = realtime({ bus: receiver });
			const a = await createTestServer({ handler: {
				...hooks,
				init(ctx) {
					if (TEST_PLATFORM_CONTRACT.members.deliverReceivedBatch) {
						delivered = vi.spyOn(ctx.platform, 'deliverReceivedBatch');
						wrapped = receiver.wrap(ctx.platform);
					}
					return hooks.init(ctx);
				},
				upgrade: req => ({ id: new URL(req.url, 'http://localhost').searchParams.get('id') })
			} });
			servers.push(a);
			const b = await createTestServer({ handler: {} });
			servers.push(b);
			await receiver.activate(a.platform);
			await sender.activate(b.platform);
			if (kind === 'sharded') await receiver.follow(topic);
			async function watch(user) {
				const socket = new WebSocket(a.wsUrl + '?id=' + user);
				sockets.push(socket);
				const frames = [];
				socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
				await once(socket, 'open');
				socket.send(JSON.stringify({ rpc: path + '/__rooms', id: 'list', args: [], stream: true }));
				await expect.poll(() => frames.find(frame => frame.event === 'list')?.data, { timeout: 5000 }).toMatchObject({ ok: true });
				return frames;
			}
			const [guest, host] = await Promise.all([watch('guest'), watch('host')]);
			computations.length = 0;
			const names = ['private-game', 'public-game'];
			const messages = names.map(name => ({
				topic, event: 'created',
				data: { topic: 'game:' + name, count: 1, args: [name], meta: { private: name === names[0] } }
			}));
			sender.wrap(b.platform).publishBatched(messages);
			await expect.poll(() => JSON.stringify(guest), { timeout: 5000 }).toContain('public-game');
			expect(JSON.stringify(guest)).not.toContain('private-game');
			const expected = names.map(name => 'game:' + name);
			await expect.poll(() => host.filter(frame => frame.topic === topic).map(frame => frame.data.topic)).toEqual(expected);
			expect(effects).toEqual(expected);
			expect(reductions).toEqual(expected);
			expect(computations).toEqual(expected);
			// Earlier adapters deliver through publishBatched. A bus wrapped
			// before init must also pick up the newer inbound method.
			if (delivered) {
				expect(delivered).not.toHaveBeenCalled();
				const ordinary = { topic: 'news', event: 'created', data: 1, options: { seq: 42 } };
				const target = typeof wrapped.deliverReceivedBatch === 'function' ? wrapped : a.platform;
				target.deliverReceivedBatch([messages[0], ordinary], { compress: true });
				expect(delivered.mock.calls).toEqual([[[ordinary], { compress: true }]]);
				await expect.poll(() => effects).toEqual([...expected, expected[0]]);
				target.deliverReceivedBatch([messages[0]], { compress: true });
				expect(delivered).toHaveBeenCalledTimes(1);
				await expect.poll(() => effects).toEqual([...expected, expected[0], expected[0]]);
				expect(JSON.stringify(guest)).not.toContain('private-game');
			}
		} finally {
			delivered?.mockRestore();
			for (const socket of sockets) socket.close();
			await Promise.all([receiver.deactivate(), sender.deactivate()]);
			await Promise.all(clients.map(client => client.quit()));
		}
	}, 20000);
}

/**
 * Instance A runs realtime with an effect, a derived stream and an aggregate on
 * one source topic. Instance B is a plain server that publishes that topic
 * through its own bus, so everything A sees arrives as a received message.
 */
async function cluster(kind, order) {
	const id = ++n;
	const source = 'received-' + kind + '-' + order + '-' + id;
	const seen = { effect: [], derived: 0, aggregate: [] };
	__registerEffect('received/effect' + id, live.effect([source], (event, data) => { seen.effect.push(data.i); }));
	__registerDerived('received/derived' + id, live.derived([source], async () => { seen.derived++; return { runs: seen.derived }; }));
	__registerAggregate('received/aggregate' + id, live.aggregate(source, {
		count: { init: () => 0, reduce: (count) => count + 1 }
	}, { topic: source + ':counts', windows: { total: { type: 'lifetime' } } }));
	__registerEffect('received/counts' + id, live.effect([source + ':counts:total'], (event, data) => { seen.aggregate.push(data.count); }));

	const client = transport(kind);
	const busA = createBus(kind, client);
	const busB = createBus(kind, client);
	buses.push(busA, busB);
	let a;
	if (order === 'realtime-first') {
		a = await createTestServer({ handler: realtime({ bus: busA }) });
		servers.push(a);
		await busA.activate(a.platform);
	} else {
		// The bus holds the platform before realtime wraps it.
		a = await createTestServer({ handler: {} });
		servers.push(a);
		setBus(busA);
		await busA.activate(a.platform);
		_activateDerived(a.platform);
	}
	if (kind === 'sharded') await busA.follow(source);
	const b = await createTestServer({ handler: {} });
	servers.push(b);
	await busB.activate(b.platform);
	const runsBefore = seen.derived;
	busB.wrap(b.platform).publish(source, 'created', { i: 1 });
	return { seen, runsBefore };
}

for (const kind of ['pubsub', 'sharded']) {
	it.each(['configured', 'wrapped by createMessage'])(`projects a row once for the viewers of two servers on a ${kind} bus %s`, async wiring => {
		const topic = 'projected-' + ++n;
		const raw = id => ({ id, secret: 'raw' }), shown = id => ({ id, passes: 1 });
		__register('projected/rows' + n, live.public(live.stream(topic, () => [], {
			merge: 'crud', key: 'id', transform: row => ({ id: row.id, passes: (row.passes ?? 0) + 1 })
		})));
		const send = live.public(({ platform }) => {
			platform.publish(topic, 'updated', raw(1));
			platform.topic(topic).updated(raw(2));
			platform.batch([{ topic, event: 'updated', data: raw(3) }]);
			platform.publishBatched([{ topic, event: 'updated', data: raw(4) }]);
		});
		__register('projected/send' + n, send);
		const client = transport(kind);
		const [busA, busB] = [createBus(kind, client), createBus(kind, client)];
		buses.push(busA, busB);
		const a = await createTestServer({ handler: realtime(wiring === 'configured' ? { bus: busA } : { message: createMessage({ platform: p => busA.wrap(p) }) }) });
		servers.push(a);
		await busA.activate(a.platform);
		// The other server publishes rows its own projection has seen.
		const b = await createTestServer({ handler: { subscribe: () => true } });
		servers.push(b);
		await busB.activate(b.platform);
		if (kind === 'sharded') { await busA.follow(topic); await busB.follow(topic); }
		const watch = async (url, frame) => {
			const socket = new WebSocket(url), rows = [], frames = [];
			socket.onmessage = ({ data }) => {
				const frame = JSON.parse(data);
				for (const item of frame.type === 'batch' ? frame.events : [frame]) (item.topic === topic && item.event === 'updated' ? rows : frames).push(item.data ?? item);
			};
			await once(socket, 'open');
			socket.send(JSON.stringify(frame));
			await vi.waitFor(() => expect(frames.some(item => item.ok || item.type === 'subscribed')).toBe(true));
			return { socket, rows };
		};
		const near = await watch(a.wsUrl, { rpc: 'projected/rows' + n, id: 'rows', args: [], stream: true });
		const far = await watch(b.wsUrl, { type: 'subscribe', topic, ref: 1 });
		near.socket.send(JSON.stringify({ rpc: 'projected/send' + n, id: 'send', args: [] }));
		const rows = [1, 2, 3, 4].map(shown);
		await vi.waitFor(() => expect([near.rows, far.rows]).toEqual([rows, rows]));
		const other = busB.wrap(b.platform);
		other.publish(topic, 'updated', shown(5));
		other.publishBatched([{ topic, event: 'updated', data: shown(6) }, { topic, event: 'updated', data: shown(7) }]);
		await vi.waitFor(() => expect(near.rows.slice(4)).toEqual([5, 6, 7].map(shown)));
		near.socket.close();
		far.socket.close();
	});

	it.each(['batch', 'publishBatched'])(`delivers local observer values once during ${kind} %s commit callbacks`, async method => {
		const bus = createBus(kind, transport(kind));
		buses.push(bus);
		const topic = 'local-receipt-' + ++n;
		const seen = [], committed = [];
		__registerEffect('received/local' + n, live.effect([topic], (event, data) => { seen.push(data); }));
		const server = await createTestServer({ handler: realtime({ bus }) });
		servers.push(server);
		const first = { toJSON: vi.fn(() => ({ projected: 1 })) };
		const second = { toJSON: vi.fn(() => ({ projected: 2 })) };
		server.platform[method]([{ topic, event: 'set', data: first }], {
			onCommit(entry) {
				committed.push(entry.data);
				server.platform.publish(topic, 'set', second, { onCommit: () => committed.push('nested') });
			}
		});
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(committed).toHaveLength(2);
		expect(committed[0]).toBe(first);
		expect(committed[1]).toBe('nested');
		if (typeof bus.resolvePublishData === 'function') {
			expect(seen[0]).toBe(second);
			expect(seen[1]).toBe(first);
			if (method === 'batch') expect(first.toJSON).toHaveBeenCalledTimes(1);
			expect(second.toJSON).toHaveBeenCalledTimes(1);
		} else {
			// Older buses expose only their JSON projections for explicit receipts.
			expect(JSON.parse(JSON.stringify(seen))).toEqual([{ projected: 2 }, { projected: 1 }]);
		}
	});

	for (const order of ['realtime-first', 'bus-first']) {
		it(`fires effects, derived streams and aggregates for a ${kind} bus message from another instance (${order})`, async () => {
			const { seen, runsBefore } = await cluster(kind, order);
			await vi.waitFor(() => {
				expect(seen.effect).toEqual([1]);
				expect(seen.derived).toBeGreaterThan(runsBefore);
				expect(seen.aggregate).toEqual([1]);
			});
			// Exactly once: a second fire from another wrapped layer would land after
			// the first one satisfied waitFor.
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(seen.effect).toEqual([1]);
			expect(seen.aggregate).toEqual([1]);
		});
	}
}
