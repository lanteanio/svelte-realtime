// What a page shows after a reload by `invalidateOn` that it was away for, or
// whose trigger came while it was loading. The real client against the test
// server of the adapter, with its replay buffer in memory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect, ready } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, LiveError, publish, realtime, __register, _prepareHmr, _restoreHmr, _resetInvalidationWatch, _resetLifecycle } from '../src/server.js';
import { __stream, resumeOnline, simulateOffline } from '../src/client.js';
import { _topicInvalidationWatch } from '../src/server/state.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A publish that no loader is the cause of.
const outside = AsyncResource.bind(send => send());
const poll = read => expect.poll(read, { timeout: 3000, interval: 5 });

let server, hooks, conn, count = 0;
const stops = [];

beforeAll(async () => {
	_resetLifecycle();
	hooks = realtime();
	server = await createTestServer({ handler: hooks });
	conn = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
	await ready();
});

beforeEach(() => { server.platform.replay = createReplay({ size: 20 }); });

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	resumeOnline();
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

const gone = () => poll(() => server.platform.connections).toBe(0);

describe.each([true, false])('a page that was away, replay %s', replay => {
	it('shows the rows of a reload for somebody else', async () => {
		const list = declare({ replay }), page = list.open();
		await poll(() => page.current).toEqual(list.rows);
		await list.visit();
		simulateOffline();
		await poll(() => server.platform.connections).toBe(1);
		list.change({ id: 1, text: 'new' }, { id: 2 });
		await poll(() => list.loads).toBe(3);
		resumeOnline();
		await poll(() => page.current).toEqual([{ id: 1, text: 'new' }, { id: 2 }]);
		expect(list.loads).toBe(4);
	});

	it('shows what a trigger tells about when nobody was there to reload', async () => {
		const list = declare({ replay }), page = list.open();
		await poll(() => page.current).toEqual(list.rows);
		simulateOffline();
		await gone();
		list.change({ id: 1, text: 'new' });
		resumeOnline();
		await poll(() => page.current).toEqual([{ id: 1, text: 'new' }]);
		expect(list.loads).toBe(2);
	});
});

it('answers a page that missed nothing from the buffer, also after reloads and events', async () => {
	const list = declare({ replay: true }), page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	list.change({ id: 1, text: 'new' });
	await poll(() => page.current).toEqual([{ id: 1, text: 'new' }]);
	simulateOffline();
	await gone();
	publish(list.topic, 'created', { id: 2 });
	resumeOnline();
	await poll(() => page.current).toEqual([{ id: 1, text: 'new' }, { id: 2 }]);
	simulateOffline();
	await gone();
	resumeOnline();
	await poll(() => page.status.current).toBe('connected');
	publish(list.topic, 'created', { id: 3 });
	await poll(() => page.current.length).toBe(3);
	expect(list.loads).toBe(2);
});

it('keeps a trigger for a disconnected page across a module reload', async () => {
	const list = declare({ replay: true }), page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	simulateOffline();
	await gone();
	_restoreHmr(_prepareHmr());
	list.change({ id: 1, text: 'edited' });
	resumeOnline();
	await poll(() => page.current).toEqual(list.rows);
	expect(list.loads).toBe(2);
});

it.each([false, true])('discards a reload that outlives its last subscriber, another trigger while away %s', async another => {
	const gate = Promise.withResolvers();
	const list = declare({ replay: true }, () => list.loads === 2 ? gate.promise : undefined);
	const page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	list.change({ id: 1, text: 'slow' });
	await poll(() => list.loads).toBe(2);
	const detached = _topicInvalidationWatch.values().next().value.watchers[0];
	let before;
	try {
		simulateOffline();
		await gone();
		if (another) list.change({ id: 1, text: 'new' });
		resumeOnline();
		await poll(() => page.current).toEqual(list.rows);
		before = server.platform.replay.seq(list.topic);
	} finally { gate.resolve(); }
	await poll(() => detached.reloading).toBe(false);
	expect(server.platform.replay.seq(list.topic)).toBe(before);
	expect(page.current).toEqual(list.rows);
});

it('keeps the rows of a reload out of the buffer and sends them once', async () => {
	const list = declare({ replay: true }), page = list.open(), lists = [];
	await poll(() => page.current).toEqual(list.rows);
	stops.push(conn.on(list.topic).subscribe(frame => { if (frame) lists.push(frame); }));
	list.change({ id: 1, text: 'x'.repeat(5000) });
	await poll(() => lists.length).toBe(1);
	expect(lists[0]).toMatchObject({ event: 'refreshed', data: list.rows, seq: 1 });
	const { events, seq } = server.platform.replay.read(list.topic, 0);
	expect(seq).toBe(1);
	expect(JSON.stringify(events).length).toBeLessThan(200);
});

it('still sends the rows when the buffer refuses the notice', async () => {
	const list = declare({ replay: true }), page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	// Once the application supplies a number, the buffer refuses to assign its own.
	const { replay } = server.platform;
	replay.publish(server.platform, list.topic, 'created', { id: 2 }, { seq: 1 });
	await poll(() => page.current.length).toBe(2);
	list.change({ id: 1, text: 'new' });
	await poll(() => page.current).toEqual(list.rows);
	expect(replay.seq(list.topic)).toBe(1);
});

it('leaves the numbers of the application alone', async () => {
	const list = declare({ replay: true, delta: { fromSeq: () => null } }), page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	list.change({ id: 1, text: 'new' });
	await poll(() => page.current).toEqual(list.rows);
	expect(server.platform.replay.seq(list.topic)).toBe(0);
});

it('ignores a match after ten minutes with no other departures', async () => {
	const list = declare({ replay: true }), page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	page.leave();
	const entry = () => _topicInvalidationWatch.values().next().value;
	await poll(() => entry()?.left?.size).toBe(1);
	entry().left.values().next().value.at -= 600_000;
	list.change({ id: 1, text: 'new' });
	expect(server.platform.replay.seq(list.topic)).toBe(0);
	expect(_topicInvalidationWatch.size).toBe(0);
});

it('remembers only topics that had a page, and only up to the first match', async () => {
	const list = declare({ replay: true }), plain = declare();
	const pages = [list.open(), plain.open()];
	for (const page of pages) await poll(() => page.current).toEqual([{ id: 1, text: 'old' }]);
	for (const page of pages) page.leave();
	await poll(() => _topicInvalidationWatch.size).toBe(1);
	list.change({ id: 1 });
	list.change({ id: 1 });
	expect(_topicInvalidationWatch.size).toBe(0);
	expect(server.platform.replay.seq(list.topic)).toBe(1);
	expect(list.loads).toBe(1);
});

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

it.each([{}, { replay: true }])('keeps the list that the application publishes during both runs of a reload, %j', async options => {
	const list = declare(options, async (_, ctx) => {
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

// Last, because the server does not start again.
it('tells a page that comes back to another server about a trigger during the shutdown', async () => {
	const list = declare({ replay: true }), page = list.open();
	await poll(() => page.current).toEqual(list.rows);
	const done = hooks.shutdown({ platform: server.platform });
	list.change({ id: 1, text: 'new' });
	list.change({ id: 1, text: 'newer' });
	await done;
	expect(list.loads).toBe(1);
	expect(server.platform.replay.read(list.topic, 0).events).toHaveLength(1);
});
