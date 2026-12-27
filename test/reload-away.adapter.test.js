// What a page shows after a reload by `invalidateOn` whose trigger came while
// it was loading. The real client against the test server of the adapter, with
// its replay buffer in memory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect, ready } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, LiveError, publish, realtime, __register, _prepareHmr, _resetInvalidationWatch, _resetLifecycle } from '../src/server.js';
import { __stream } from '../src/client.js';
import { _topicInvalidationWatch } from '../src/server/state.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A publish that no loader is the cause of.
const outside = AsyncResource.bind(send => send());
const poll = read => expect.poll(read, { timeout: 3000, interval: 5 });

let server, conn, count = 0;
const stops = [];

beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	conn = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
	await ready();
});

beforeEach(() => { server.platform.replay = createReplay({ size: 20 }); });

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	_resetInvalidationWatch();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
});

/** A list with rows of its own, a source that reloads it, and a count of its loader. */
function declare(options = {}, during = async () => {}) {
	const topic = 'away-' + ++count, path = 'away' + count + '/list';
	const list = {
		topic, rows: [{ id: 1, text: 'old' }], loads: 0,
		change(...rows) { list.rows = rows; publish(topic + ':import', 'done', {}); },
		open() {
			const store = __stream(path, { merge: options.merge ?? 'crud' });
			const detach = store.subscribe(() => {});
			stops.push(detach);
			return Object.assign(store, { leave: detach });
		},
		/** A visitor on another connection. */
		async visit() {
			const socket = new WebSocket(server.wsUrl);
			stops.push(() => socket.close());
			await new Promise(resolve => { socket.onopen = resolve; });
			const loads = list.loads;
			socket.send(JSON.stringify({ rpc: path, id: 'visit', args: [], stream: true }));
			await poll(() => list.loads).toBeGreaterThan(loads);
			return socket;
		}
	};
	__register(path, live.public(live.stream(topic, async ctx => {
		list.loads++;
		const { rows } = list;
		await during(list, ctx);
		return rows;
	}, { merge: 'crud', invalidateOn: topic + ':import', ...options })));
	return list;
}

describe('a trigger while the first page loads', () => {
	it.each([1, 3])('leads to one more load for %i of them', async triggers => {
		const list = declare({}, async () => {
			if (list.loads > 1) return;
			for (let i = 1; i <= triggers; i++) {
				await sleep(5);
				outside(() => list.change({ id: 1, text: 'change ' + i }));
			}
		});
		const page = list.open();
		await poll(() => page.current).toEqual([{ id: 1, text: 'change ' + triggers }]);
		await poll(() => _topicInvalidationWatch.values().next().value?.watchers[0]?.reloading).toBe(false);
		expect(list.loads).toBe(2);
	});

	it('reaches the page of a connection that comes while the first one still loads', async () => {
		const gates = [];
		const list = declare({}, (_, ctx) => ctx.rerun ? undefined : new Promise(resolve => gates.push(resolve)));
		const first = await list.visit();
		const page = list.open();
		await poll(() => gates.length).toBe(2);
		outside(() => list.change({ id: 1, text: 'new' }));
		first.close();
		await poll(() => server.platform.connections).toBe(1);
		for (const open of gates) open();
		await poll(() => page.current).toEqual([{ id: 1, text: 'new' }]);
		expect(list.loads).toBe(3);
	});

	it('is not lost when a loader that fails came first', async () => {
		const first = Promise.withResolvers(), second = Promise.withResolvers();
		const list = declare({}, (_, ctx) => ctx.rerun ? undefined : (list.loads === 1 ? first : second).promise);
		await list.visit();
		const page = list.open();
		await poll(() => list.loads).toBe(2);
		outside(() => list.change({ id: 1, text: 'new' }));
		first.reject(new LiveError('CONFLICT', 'no'));
		second.resolve();
		await poll(() => page.current).toEqual([{ id: 1, text: 'new' }]);
		expect(list.loads).toBe(3);
	});

	it('leaves nothing behind when the loader fails or the page goes', async () => {
		const failing = declare({}, async () => { throw new LiveError('CONFLICT', 'no'); });
		const page = failing.open();
		await poll(() => page.error?.current?.code).toBe('CONFLICT');
		expect(_topicInvalidationWatch.size).toBe(0);
		let open;
		const slow = declare({ replay: true }, () => new Promise(resolve => { open = resolve; }));
		(await slow.visit()).close();
		await poll(() => server.platform.connections).toBe(1);
		outside(() => slow.change({ id: 2 }));
		open();
		await poll(() => _topicInvalidationWatch.size).toBe(0);
		expect(slow.loads).toBe(1);
	});

	it('does not count what the loader publishes itself', async () => {
		const list = declare({}, async () => { publish(list.topic + ':import', 'done', {}); });
		const page = list.open();
		await poll(() => page.current).toEqual(list.rows);
		await poll(() => _topicInvalidationWatch.values().next().value?.watchers[0]?.reloading).toBe(false);
		expect(list.loads).toBe(1);
		await list.visit();
		// Somebody was there already, whom the loader of the new page may tell something.
		await poll(() => list.loads).toBe(3);
	});
});

it('keeps the list that the application publishes during both runs of a reload', async () => {
	const list = declare({}, async (_, ctx) => {
		if (!ctx.rerun) return;
		list.rows = [...list.rows, { id: 10 + list.loads }];
		publish(list.topic, 'refreshed', list.rows);
		publish(list.topic, 'created', { id: 20 + list.loads });
	});
	const page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	const lists = [];
	stops.push(conn.on(list.topic).subscribe(frame => { if (frame?.event === 'refreshed') lists.push(frame.data); }));
	publish(list.topic + ':import', 'done', {});
	await poll(() => lists.length).toBe(3);
	expect(lists[2]).toEqual([{ id: 1, text: 'old' }, { id: 12 }, { id: 13 }, { id: 23 }]);
	expect(page.current).toEqual(lists[2]);
	expect(list.loads).toBe(3);
});
