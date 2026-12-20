import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { enableSignals, setBus, setOperationalEventSink } from '../src/server.js';

function deferred() {
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return { promise, resolve };
}

describe('enableSignals after asynchronous connection setup', () => {
	let server, client;
	afterEach(async () => {
		client?.close();
		await server?.close();
	});

	it('reports a failed shard subscription without user data and permits a retry', async context => {
		// A manually installed bus rejects follow until its subscriber starts.
		const redis = createRedisClient({ options: { lazyConnect: true }, autoShutdown: false });
		const bus = createShardedBus(redis);
		const failures = [];
		const restore = setOperationalEventSink(event => {
			if (event.component === 'server.signals') failures.push(event);
		});
		try {
			if (!bus[Symbol.for('svelte-realtime.follow-signals.v1')]) context.skip('Installed bus does not support signals');
			setBus(bus);
			const done = deferred();
			server = await createTestServer({ handler: {
				upgrade: () => ({ id: 'alice' }),
				async open(ws) {
					enableSignals(ws);
					enableSignals(ws);
					await new Promise(resolve => setImmediate(resolve));
					enableSignals(ws);
					await new Promise(resolve => setImmediate(resolve));
					done.resolve();
				}
			} });
			client = new WebSocket(server.wsUrl);
			await done.promise;
			const failure = { event: 'signal.subscription.failed', attributes: { operation: 'follow' } };
			expect(failures).toMatchObject([failure, failure]);
			expect(JSON.stringify(failures)).not.toContain('alice');
		} finally {
			restore();
			setBus(null);
			await redis.quit();
		}
	});

	it('ignores a real native socket that closed while its open hook awaited setup', async () => {
		const opened = deferred(), resume = deferred(), completed = deferred(), closed = deferred();
		let failure;
		server = await createTestServer({ handler: {
			upgrade() { return { id: 'alice' }; },
			async open(ws) {
				opened.resolve();
				await resume.promise;
				try { enableSignals(ws); } catch (error) { failure = error; }
				completed.resolve();
			},
			close() { closed.resolve(); }
		} });
		client = new WebSocket(server.wsUrl);
		await opened.promise;
		await new Promise((resolve, reject) => {
			if (client.readyState === WebSocket.OPEN) return resolve();
			client.addEventListener('open', resolve, { once: true });
			client.addEventListener('error', reject, { once: true });
		});
		client.close();
		await closed.promise;
		resume.resolve();
		await completed.promise;
		expect(failure).toBeUndefined();
	});

	it('contains a subscription failure after reading user data', () => {
		expect(() => enableSignals({
			getUserData: () => ({ id: 'alice' }),
			subscribe() { throw new Error('WebSocket is closed'); }
		})).not.toThrow();
	});

	it('still rejects invalid user ids on live sockets', () => {
		let subscribed = false;
		expect(() => enableSignals({
			getUserData: () => ({ id: 'bad\nid' }),
			subscribe() { subscribed = true; }
		})).toThrow('enableSignals');
		expect(subscribed).toBe(false);
	});
});
