import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { live, realtime, __registerEffect, __registerDerived, __registerAggregate, _activateDerived, _resetAggregates, setBus } from '../src/server.js';

const servers = [];
const buses = [];

afterEach(async () => {
	await Promise.all(buses.splice(0).map(bus => bus.deactivate()));
	await Promise.all(servers.splice(0).map(server => server.close()));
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
