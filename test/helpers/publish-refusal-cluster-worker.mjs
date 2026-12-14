import { parentPort } from 'node:worker_threads';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { setOperationalEventSink } from '../../src/shared/diagnostic.js';
import { live, realtime, __register } from '../../src/server.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 10000;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

const records = [];
const restoreSink = setOperationalEventSink((record) => { records.push(record); });
const server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'visitor' }) } });
const socket = new WebSocket(server.wsUrl);
const frames = [];
let next = 0;

socket.addEventListener('message', ({ data }) => {
	if (typeof data !== 'string') return;
	const frame = JSON.parse(data);
	const shared = { topic: frame.topic, event: frame.event };
	if (Array.isArray(frame.events)) for (const entry of frame.events) frames.push({ ...shared, ...entry });
	else frames.push(frame);
});

await new Promise((resolve, reject) => {
	socket.addEventListener('open', resolve, { once: true });
	socket.addEventListener('error', reject, { once: true });
});

async function call(rpc, args = [], extra = {}) {
	const id = 'w' + (++next);
	socket.send(JSON.stringify({ rpc, id, args, ...extra }));
	return (await until(() => frames.find((f) => f.topic === '__rpc' && f.event === id), 'reply to ' + rpc)).data;
}

try {
	__register('cluster/feed', live.public(live.stream('cfeed', async () => [], { merge: 'latest' })));
	await call('cluster/feed', [], { stream: true });

	__register('cluster/badTopic', live.public(live((ctx, id) => {
		ctx.publish('room:' + id, 'created', 1, { seq: false });
		return 'sent';
	})));
	__register('cluster/badEvent', live.public(live((ctx, ev) => {
		try {
			ctx.publish('cfeed', ev, 1, { seq: false });
			return 'sent';
		} catch (err) {
			return err.code;
		}
	})));
	__register('cluster/badData', live.public(live((ctx) => {
		ctx.publish('cfeed', 'good', 1, { seq: false });
		ctx.publish('cfeed', 'bad', 1n, { seq: false });
		return 'sent';
	})));
	__register('cluster/debounceBadTopic', live.public(live((ctx, id) => {
		ctx.publishDebounced('room:' + id, 'created', 1, 15);
		return 'sent';
	})));
	__register('cluster/debounceBadData', live.public(live((ctx) => {
		ctx.publishDebounced('cfeed', 'late', { n: 1n }, 15);
		return 'sent';
	})));
	__register('cluster/throttleTrailingBadData', live.public(live((ctx) => {
		ctx.publishThrottled('cfeed', 'tick', 1, 15);
		ctx.publishThrottled('cfeed', 'tick', { n: 1n }, 15);
		return 'sent';
	})));
	__register('cluster/throttleAfter', live.public(live((ctx) => {
		ctx.publishThrottled('cfeed', 'tick', 2, 15);
		return 'sent';
	})));
	__register('cluster/batchBadTopic', live.public(live((ctx, id) => {
		ctx.batch(() => {
			ctx.publish('cfeed', 'never', 1, { seq: false });
			ctx.publish('room:' + id, 'created', 1, { seq: false });
		});
		return 'sent';
	})));

	const board = live.room({
		topic: (_ctx, id) => 'cboard:' + id,
		topicArgs: 1,
		init: async () => [],
		guard: () => true,
		actions: { add: async (ctx, _id, text) => { ctx.publish('created', { id: 1, text }, { seq: false }); return 'added'; } }
	});
	for (const [name, action] of Object.entries(board.__actions)) __register('cluster/board/' + name, action);

	const badTopic = await call('cluster/badTopic', ['4"2']);
	const badEvent = await call('cluster/badEvent', ['ev"bad']);
	const badData = await call('cluster/badData');
	const debounceBadTopic = await call('cluster/debounceBadTopic', ['4"2']);
	const debounceBadData = await call('cluster/debounceBadData');
	const throttleTrailing = await call('cluster/throttleTrailingBadData');
	const batchBadTopic = await call('cluster/batchBadTopic', ['4"2']);
	const roomBad = await call('cluster/board/add', ['4"2', 'hi']);
	const roomGood = await call('cluster/board/add', ['42', 'hi']);

	await sleep(60);
	const throttleAfter = await call('cluster/throttleAfter');
	await sleep(40);

	const feedEvents = frames.filter((f) => f.topic === 'cfeed').map((f) => ({ event: f.event, data: f.data }));
	const deferredLanes = records.filter((r) => r.event === 'publish.deferred.failed').map((r) => r.attributes.lane);

	const result = {
		badTopic,
		badEvent,
		badData,
		debounceBadTopic,
		debounceBadData,
		throttleTrailing,
		throttleAfter,
		batchBadTopic,
		roomBad,
		roomGood,
		feedEvents,
		deferredLanes
	};
	socket.close();
	await server.close();
	restoreSink();
	parentPort.postMessage(result);
} catch (err) {
	try { socket.close(); } catch {}
	try { await server.close(); } catch {}
	restoreSink();
	throw err;
}
