// A relay-gap marker on __replay:<topic> makes a mounted stream re-snapshot
// its topic. Driven through the real adapter client over a mock WebSocket.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { MockWebSocket } from './helpers/mock-websocket.js';

/** Build a raw 0x03 game-lane binary frame for [event, { source }] with seq=0. */
function buildGameLaneBinaryFrame(topicId, event, source) {
	const enc = new TextEncoder();
	const evBytes = enc.encode(event);
	const keyBytes = enc.encode('source');
	const valBytes = enc.encode(source);
	const bytes = [
		0x03, 1, topicId, 0, // tag=0x03, schema=1, topicId, seq=0
		6, 2, // TAG_ARRAY, len=2
		5, evBytes.length, ...evBytes, // TAG_STRING, event
		7, 1, // TAG_OBJECT, len=1
		keyBytes.length, ...keyBytes, // key 'source'
		5, valBytes.length, ...valBytes // TAG_STRING, source
	];
	return new Uint8Array(bytes);
}


const savedWebSocket = globalThis.WebSocket;
const savedWindow = globalThis.window;

/** @type {any} */
let adapter;
/** @type {any} */
let client;
/** @type {any} */
let runtime;

const tick = () => new Promise((r) => setTimeout(r, 0));
const rpcFrames = (ws) => ws.frames().flatMap((f) => (Array.isArray(f.batch) ? f.batch : (f.rpc !== undefined ? [f] : [])));
const subscribes = (ws, path) => rpcFrames(ws).filter((f) => f.rpc === path && f.stream === true);
const answer = (ws, frame, data) => ws.receive({ topic: '__rpc', event: frame.id, data });

beforeEach(async () => {
	vi.resetModules();
	MockWebSocket.sockets = [];
	globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
	globalThis.window = /** @type {any} */ ({
		location: { protocol: 'http:', host: 'localhost:5173' },
		addEventListener() {},
		removeEventListener() {}
	});
	adapter = await import('svelte-adapter-uws/client');
	client = await import('../src/client.js');
	runtime = await import('../src/client-runtime.js');
});

afterEach(() => {
	vi.useRealTimers();
	runtime.resetRuntimeEnv();
	adapter.connect().close();
});

afterAll(() => {
	globalThis.WebSocket = savedWebSocket;
	if (savedWindow === undefined) delete globalThis.window;
	else globalThis.window = savedWindow;
});

/** Mount a stream on 'items' and load it with a resume cursor at seq 7. */
async function loadedStream(epoch) {
	const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
	let value;
	const off = store.subscribe((v) => { value = v; });
	await tick();
	await tick();
	const ws = MockWebSocket.sockets[0];
	answer(ws, subscribes(ws, 'items/list')[0], { ok: true, data: [{ id: 1 }], topic: 'items', merge: 'crud', key: 'id', seq: 7, epoch });
	await tick();
	expect(value).toEqual([{ id: 1 }]);
	return { ws, off, store, value: () => value };
}

const gap = (ws, j) => ws.receive(j === undefined
	? { topic: '__replay:items', event: 'gap', data: { lost: 3 } }
	: { topic: '__replay:items', event: 'gap', data: { lost: 3 }, j });

const sourceGap = (ws, j) => ws.receive({
	topic: 'items', event: '__realtime.gap', data: { source: 'postgres-notify', reason: 'reconnect' }, j
});

describe('relay gap markers', () => {
	it('delivers numbered application rows with a request id before advancing the cursor', async () => {
		const { ws, off, value } = await loadedStream(17);
		try {
			const row = { id: 8, reqId: 'business-id' };
			ws.receive({ topic: 'items', event: 'created', data: row, seq: 8, epoch: 17 });
			ws.receive({ topic: 'items', event: 'created', data: { id: 9 }, seq: 9, epoch: 17 });
			await tick();
			expect(value()).toEqual([{ id: 1 }, row, { id: 9 }]);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
		} finally { off(); }
	});

	it.each([17, undefined])('orders swapped frames and ignores duplicates without a request (epoch %s)', async epoch => {
		const { ws, off, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			const send = seq => ws.receive({ topic: 'items', event: 'created', data: { id: seq }, seq, epoch });
			send(9);
			send(10);
			send(9);
			expect(value()).toEqual([{ id: 1 }]);
			send(8);
			send(8);
			send(10);
			await vi.advanceTimersByTimeAsync(500);
			expect(value().map(row => row.id)).toEqual([1, 8, 9, 10]);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
		} finally { off(); }
	});

	it('resumes after the last ordered frame even if a duplicate arrives after the swap', async () => {
		const { ws, off, store, value } = await loadedStream(17);
		const send = seq => ws.receive({ topic: 'items', event: 'updated', data: { id: 1, version: seq }, seq, epoch: 17 });
		send(9);
		send(8);
		send(8);
		await tick();
		expect(value()).toEqual([{ id: 1, version: 9 }]);
		off();
		await tick();
		const stop = store.subscribe(() => {});
		try {
			await tick();
			const requests = subscribes(ws, 'items/list');
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({ seq: 9, epoch: 17 });
			const data = [10, 11].map(seq => ({ event: 'updated', data: { id: 1, version: seq }, seq }));
			answer(ws, requests[1], { ok: true, topic: 'items', replay: true, seq: 11, epoch: 17, data });
			send(10);
			await tick();
			expect(store.current).toEqual([{ id: 1, version: 11 }]);
		} finally { stop(); }
	});

	it.each(['before', 'after'])('keeps the cursor when a live frame repeats a replayed event %s the answer', async when => {
		const { ws, off, store } = await loadedStream(17);
		const send = seq => ws.receive({ topic: 'items', event: 'created', data: { id: seq }, seq, epoch: 17 });
		off();
		await tick();
		let stop = store.subscribe(() => {});
		await tick();
		try {
			const request = subscribes(ws, 'items/list')[1];
			answer(ws, request, { attach: true, topic: 'items' });
			if (when === 'before') send(9);
			const data = [8, 9].map(seq => ({ event: 'created', data: { id: seq }, seq }));
			answer(ws, request, { ok: true, topic: 'items', replay: true, seq: 9, epoch: 17, data });
			if (when === 'after') send(9);
			send(10);
			await tick();
			expect(store.current.map(row => row.id)).toEqual([1, 8, 9, 10]);
			stop();
			await tick();
			stop = store.subscribe(() => {});
			await tick();
			const requests = subscribes(ws, 'items/list');
			expect(requests).toHaveLength(3);
			expect(requests[2]).toMatchObject({ seq: 10, epoch: 17 });
		} finally { stop(); }
	});

	it('drops a pending sequence timer on release and resumes at the contiguous cursor', async () => {
		const { ws, off, store } = await loadedStream(17);
		vi.useFakeTimers();
		ws.receive({ topic: 'items', event: 'created', data: { id: 9 }, seq: 9, epoch: 17 });
		off();
		await vi.advanceTimersByTimeAsync(500);
		expect(subscribes(ws, 'items/list')).toHaveLength(1);
		const stop = store.subscribe(() => {});
		try {
			await vi.advanceTimersByTimeAsync(20);
			expect(subscribes(ws, 'items/list').at(-1)).toMatchObject({ seq: 7, epoch: 17 });
		} finally { stop(); }
	});

	it('resumes from the contiguous prefix on lasting loss and accepts a loader fallback', async () => {
		const { ws, off, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			const send = seq => ws.receive({ topic: 'items', event: 'created', data: { id: seq }, seq, epoch: 17 });
			send(9);
			send(10);
			await vi.advanceTimersByTimeAsync(100);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(250);
			const requests = subscribes(ws, 'items/list');
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({ seq: 7, epoch: 17 });
			send(12);
			send(11);
			send(11);
			answer(ws, requests[1], { ok: true, data: [{ id: 9 }, { id: 10 }], topic: 'items', seq: 10, epoch: 17 });
			await vi.advanceTimersByTimeAsync(500);
			expect(value().map(row => row.id)).toEqual([9, 10, 11, 12]);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
		} finally { off(); }
	});

	it('orders the early suffix and ignores a partial prefix below the snapshot head', async () => {
		const { ws, off, value } = await loadedStream(17);
		try {
			gap(ws);
			await tick();
			const send = seq => ws.receive({ topic: 'items', event: 'created', data: { id: seq }, seq, epoch: 17 });
			for (const seq of [9, 13, 12, 12, 13]) send(seq);
			answer(ws, subscribes(ws, 'items/list')[1], { ok: true, data: [{ id: 10 }], topic: 'items', seq: 10, epoch: 17 });
			expect(value()).toEqual([{ id: 10 }]);
			send(11);
			await tick();
			expect(value().map(row => row.id)).toEqual([10, 11, 12, 13]);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
		} finally { off(); }
	});

	it.each([7, null])('keeps distinct late application rows after a loader at %s', async seq => {
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			const ws = MockWebSocket.sockets[0];
			answer(ws, subscribes(ws, 'items/list')[0], { ok: true, data: [], topic: 'items', seq, applicationSeq: true });
			const send = (seq, event, id) => ws.receive({ topic: 'items', event, data: { id }, seq });
			send(9, 'created', 4);
			send(8, 'created', 3);
			send(8, 'created', 5);
			send(8, 'created', 3);
			await tick();
			expect(store.current.map(row => row.id)).toEqual([4, 3, 5]);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
			vi.useFakeTimers();
			// A row deleted under a higher number stays deleted.
			send(13, 'deleted', 2);
			send(12, 'created', 2);
			await vi.advanceTimersByTimeAsync(500);
			expect(store.current.map(row => row.id)).toEqual([4, 3, 5]);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
		} finally { off(); }
	});

	it('applies competing application updates as they arrive without loading again', async () => {
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			const ws = MockWebSocket.sockets[0];
			vi.useFakeTimers();
			answer(ws, subscribes(ws, 'items/list')[0], { ok: true, data: [{ id: 1 }], topic: 'items', seq: null, applicationSeq: true });
			const send = seq => ws.receive({ topic: 'items', event: 'updated', data: { id: 1, seq }, seq });
			for (let seq = 10; seq < 400; seq += 2) { send(seq + 1); send(seq); }
			await vi.advanceTimersByTimeAsync(500);
			expect(store.current).toEqual([{ id: 1, seq: 398 }]);
			// Arrives after more events than the stream remembers.
			send(5);
			expect(store.current).toEqual([{ id: 1, seq: 5 }]);
			await vi.advanceTimersByTimeAsync(500);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
		} finally { off(); }
	});

	it('keeps early application deletions across unchanged answers', async () => {
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		let off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			const ws = MockWebSocket.sockets[0];
			answer(ws, subscribes(ws, 'items/list')[0], { ok: true, data: [], topic: 'items', seq: null, version: 'v1', applicationSeq: true });
			off(); await tick();
			off = store.subscribe(() => {});
			await tick(); await tick();
			const retry = subscribes(ws, 'items/list')[1];
			expect(retry.version).toBe('v1');
			answer(ws, retry, { attach: true, topic: 'items' });
			const send = (seq, event) => ws.receive({ topic: 'items', event, data: { id: 1 }, seq });
			send(8, 'created');
			send(9, 'deleted');
			answer(ws, retry, { ok: true, topic: 'items', data: [], unchanged: true, version: 'v1' });
			send(8, 'created');
			await tick(); await tick();
			expect(store.current).toEqual([]);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
		} finally { off(); }
	});

	it('keeps unseen late application entries and suppresses duplicates on a sparse stream', async () => {
		const store = client.__stream('items/list', { merge: 'latest', max: 20 });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			const ws = MockWebSocket.sockets[0];
			vi.useFakeTimers();
			answer(ws, subscribes(ws, 'items/list')[0], { ok: true, data: [1], topic: 'items', seq: 1, applicationSeq: true });
			const send = seq => ws.receive({ topic: 'items', event: 'push', data: seq, seq });
			for (const seq of [9, 8, 9, 8]) send(seq);
			await vi.advanceTimersByTimeAsync(500);
			expect(store.current).toEqual([1, 9, 8]);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
		} finally { off(); }
	});

	it('gives every hole of a busy stream its own wait', async () => {
		const { ws, off, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			runtime.setRuntimeEnv({ rng: { float: () => 0 } });
			const send = seq => ws.receive({ topic: 'items', event: 'created', data: { id: seq }, seq, epoch: 17 });
			// Every number arrives 20 ms late, behind its successor, so a hole
			// is open all the time and none of them for long.
			send(9);
			for (let seq = 8; seq < 60; seq += 2) {
				await vi.advanceTimersByTimeAsync(20);
				send(seq + 3);
				send(seq);
			}
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
			expect(value().map(row => row.id)).toEqual([1, ...Array.from({ length: 52 }, (_, i) => i + 8)]);
			// 60 never comes.
			await vi.advanceTimersByTimeAsync(400);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
			expect(subscribes(ws, 'items/list')[1]).toMatchObject({ seq: 59, epoch: 17 });
		} finally { off(); }
	});

	it('waits longer on a relay that is slower than the wait', async () => {
		const { ws, off, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			runtime.setRuntimeEnv({ rng: { float: () => 0 } });
			const event = seq => ({ event: 'created', data: { id: seq }, seq });
			const send = seq => ws.receive({ topic: 'items', ...event(seq), epoch: 17 });
			let head = 7;
			// Each pair arrives swapped, its first number 500 ms late.
			for (let i = 0; i < 20; i++) {
				const before = subscribes(ws, 'items/list').length;
				send(head + 2);
				await vi.advanceTimersByTimeAsync(500);
				const requests = subscribes(ws, 'items/list');
				if (requests.length > before) {
					const { seq } = requests.at(-1);
					const data = Array.from({ length: head + 2 - seq }, (_, n) => event(seq + n + 1));
					answer(ws, requests.at(-1), { ok: true, topic: 'items', replay: true, seq: head + 2, epoch: 17, data });
				}
				send(head + 1);
				head += 2;
			}
			expect(value().map(row => row.id)).toEqual([1, ...Array.from({ length: 40 }, (_, i) => i + 8)]);
			expect(subscribes(ws, 'items/list').length).toBeLessThanOrEqual(3);
		} finally { off(); }
	});

	it('asks again after a busy server refused the missing frame', async () => {
		const { ws, off, store, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			const send = seq => ws.receive({ topic: 'items', event: 'created', data: { id: seq }, seq, epoch: 17 });
			send(9);
			await vi.advanceTimersByTimeAsync(300);
			answer(ws, subscribes(ws, 'items/list')[1], { ok: false, code: 'OVERLOADED', error: 'busy' });
			send(10);
			await vi.advanceTimersByTimeAsync(0);
			expect(store.status.current).toBe('connected');
			await vi.advanceTimersByTimeAsync(2000);
			const requests = subscribes(ws, 'items/list');
			expect(requests).toHaveLength(3);
			expect(requests[2]).toMatchObject({ seq: 7, epoch: 17 });
			send(11);
			const data = [8, 9, 10].map(seq => ({ event: 'created', data: { id: seq }, seq }));
			answer(ws, requests[2], { ok: true, data, topic: 'items', replay: true, seq: 10, epoch: 17 });
			expect(value().map(row => row.id)).toEqual([1, 8, 9, 10, 11]);
		} finally { off(); }
	});

	it.each([true, false])('checks an unexpected live epoch before replacing the view (same buffer: %s)', async retained => {
		const { ws, off, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			const send = id => ws.receive({ topic: 'items', event: 'created', data: { id }, seq: id, epoch: 42 });
			send(2);
			send(3);
			await vi.advanceTimersByTimeAsync(300);
			const requests = subscribes(ws, 'items/list');
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({ seq: 7, epoch: 17 });
			answer(ws, requests[1], retained
				? { ok: true, data: [], topic: 'items', replay: true, seq: 7, epoch: 17 }
				: { ok: true, data: [{ id: 4 }], topic: 'items', replay: false, seq: 2, epoch: 42 });
			if (retained) send(5);
			await vi.advanceTimersByTimeAsync(300);
			expect(value().map(row => row.id)).toEqual(retained ? [1, 2, 3, 5] : [4]);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
		} finally { off(); }
	});

	it('preserves the feed and cursor when an early event comes from a worker epoch', async () => {
		const store = client.__stream('items/list', { merge: 'latest', max: 10 });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			vi.useFakeTimers();
			const ws = MockWebSocket.sockets[0];
			const first = subscribes(ws, 'items/list')[0];
			answer(ws, first, { attach: true, topic: 'items' });
			const send = id => ws.receive({ topic: 'items', event: 'push', data: id, seq: id, epoch: 17 });
			send(8);
			answer(ws, first, { ok: true, data: [1], topic: 'items', seq: 7, epoch: 42 });
			await vi.advanceTimersByTimeAsync(300);
			expect(store.current).toEqual([1, 8]);
			const requests = subscribes(ws, 'items/list');
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({ seq: 7, epoch: 42 });
			answer(ws, requests[1], { ok: true, data: [], topic: 'items', seq: 7, epoch: 42, replay: true });
			send(9);
			await vi.advanceTimersByTimeAsync(300);
			expect(store.current).toEqual([1, 8, 9]);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
		} finally { off(); }
	});

	it.each(['live', 'early'])('applies %s frames of any generation to a view without a checked cursor', async when => {
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			const ws = MockWebSocket.sockets[0];
			const first = subscribes(ws, 'items/list')[0];
			const loaded = { ok: true, data: [{ id: 1 }], topic: 'items', seq: 7 };
			if (when === 'early') answer(ws, first, { attach: true, topic: 'items' });
			else answer(ws, first, loaded);
			vi.useFakeTimers();
			ws.receive({ topic: 'items', event: 'created', data: { id: 2 }, seq: 8, epoch: 17 });
			ws.receive({ topic: 'items', event: 'created', data: { id: 3 }, seq: 3, epoch: 42 });
			ws.receive({ topic: 'items', event: 'created', data: { id: 4 }, seq: 9, epoch: 17 });
			if (when === 'early') answer(ws, first, loaded);
			await vi.advanceTimersByTimeAsync(500);
			expect(store.current.map(row => row.id)).toEqual([1, 2, 3, 4]);
			expect(subscribes(ws, 'items/list')).toHaveLength(1);
		} finally { off(); }
	});

	it.each([true, false])('applies frames of two generations in the order they arrived (resumed: %s)', async resumed => {
		const { ws, off, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			const send = (epoch, seq, event, id) => ws.receive({ topic: 'items', event, data: { id }, seq, epoch });
			send(42, 900, 'created', 2);
			send(17, 9, 'deleted', 2);
			send(17, 8, 'created', 3);
			send(42, 901, 'created', 4);
			await vi.advanceTimersByTimeAsync(150);
			const request = subscribes(ws, 'items/list')[1];
			expect(request).toMatchObject({ seq: 7, epoch: 17 });
			send(42, 902, 'created', 5);
			send(17, 10, 'deleted', 5);
			if (resumed) answer(ws, request, { ok: true, topic: 'items', replay: true, seq: 9, epoch: 17, data: [
				{ event: 'created', data: { id: 3 }, seq: 8 }, { event: 'deleted', data: { id: 2 }, seq: 9 }
			] });
			else answer(ws, request, { ok: true, topic: 'items', replay: false, seq: 2, epoch: 99, data: [{ id: 6 }] });
			await vi.advanceTimersByTimeAsync(0);
			if (resumed) {
				expect(value().map(row => row.id)).toEqual([1, 3, 4]);
				await vi.advanceTimersByTimeAsync(500);
				expect(subscribes(ws, 'items/list')).toHaveLength(2);
				return;
			}
			// The buffer started over: rows of the old generation are gone, and
			// what arrived after the request still applies on top.
			await vi.advanceTimersByTimeAsync(150);
			const again = subscribes(ws, 'items/list');
			expect(again).toHaveLength(3);
			expect(again[2]).toMatchObject({ seq: 2, epoch: 99 });
			answer(ws, again[2], { ok: true, topic: 'items', replay: true, seq: 2, epoch: 99, data: [] });
			expect(value().map(row => row.id)).toEqual([6]);
		} finally { off(); }
	});

	it.each(['drop', 'release'])('keeps a row of another generation when a %s cuts off the question', async how => {
		const { ws, off, store } = await loadedStream(17);
		let stop = off;
		try {
			vi.useFakeTimers();
			ws.receive({ topic: 'items', event: 'created', data: { id: 2 }, seq: 900, epoch: 42 });
			if (how === 'drop') ws.serverClose(1006);
			else { off(); await vi.advanceTimersByTimeAsync(0); stop = store.subscribe(() => {}); }
			await vi.advanceTimersByTimeAsync(5000);
			const next = MockWebSocket.sockets.at(-1);
			const request = subscribes(next, 'items/list').at(-1);
			expect(request).toMatchObject({ seq: 7, epoch: 17 });
			answer(next, request, { ok: true, topic: 'items', replay: true, seq: 8, epoch: 17, data: [{ event: 'created', data: { id: 3 }, seq: 8 }] });
			expect(store.current.map(row => row.id)).toEqual([1, 2, 3]);
		} finally { stop(); }
	});

	it('keeps new channel events during a delayed resubscription', async () => {
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		const off = store.subscribe(() => {});
		try {
			await tick();
			await tick();
			const ws = MockWebSocket.sockets[0];
			const snapshot = { ok: true, data: [], topic: 'items', channel: true };
			answer(ws, subscribes(ws, 'items/list')[0], snapshot);
			ws.receive({ topic: 'items', event: 'created', data: { id: 1 } });
			await tick();
			runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			gap(ws, 100);
			ws.receive({ topic: 'items', event: 'created', data: { id: 2 } });
			await vi.advanceTimersByTimeAsync(50);
			answer(ws, subscribes(ws, 'items/list')[1], snapshot);
			await vi.advanceTimersByTimeAsync(1);
			expect(store.current).toEqual([{ id: 1 }, { id: 2 }]);
		} finally { off(); }
	});

	it('re-snapshot the topic without an application handler and converge on the server state', async () => {
		const { ws, off, value } = await loadedStream();
		expect(subscribes(ws, 'items/list')).toHaveLength(1);
		gap(ws);
		gap(ws);
		await tick();
		const again = subscribes(ws, 'items/list');
		// Two markers before the re-snapshot went out: one re-snapshot.
		expect(again).toHaveLength(2);
		// A full snapshot: the resume cursor is no longer trusted.
		expect(again[1].seq).toBeUndefined();
		answer(ws, again[1], { ok: true, data: [{ id: 1 }, { id: 2 }, { id: 3 }], topic: 'items', merge: 'crud', key: 'id', seq: 10 });
		await tick();
		expect(value()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		// Live frames apply again after the re-snapshot.
		ws.receive({ topic: 'items', event: 'created', data: { id: 4 }, seq: 11 });
		await tick();
		expect(value()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
		off();
	});

	it('reloads on a valid external change-source notice without polluting set or latest streams', async () => {
		const { ws, off, value } = await loadedStream();
		const setStore = client.__stream('flag/state', { merge: 'set' });
		let setVal;
		const offSet = setStore.subscribe((v) => { setVal = v; });
		const latestStore = client.__stream('feed/latest', { merge: 'latest' });
		let latestVal;
		const offLatest = latestStore.subscribe((v) => { latestVal = v; });
		try {
			await tick();
			answer(ws, subscribes(ws, 'flag/state')[0], { ok: true, data: { mode: 'a' }, topic: 'items', merge: 'set', seq: 7 });
			answer(ws, subscribes(ws, 'feed/latest')[0], { ok: true, data: [{ n: 1 }], topic: 'items', merge: 'latest', seq: 7 });
			await tick();
			expect(setVal).toEqual({ mode: 'a' });
			expect(latestVal).toEqual([{ n: 1 }]);

			runtime.setRuntimeEnv({ rng: { float: () => 0 } });
			sourceGap(ws, 1000);
			await tick();

			const resumedCrud = subscribes(ws, 'items/list');
			const resumedSet = subscribes(ws, 'flag/state');
			const resumedLatest = subscribes(ws, 'feed/latest');
			expect(resumedCrud).toHaveLength(2);
			expect(resumedCrud[1].seq).toBeUndefined();
			expect(resumedSet).toHaveLength(2);
			expect(resumedSet[1].seq).toBeUndefined();
			expect(resumedLatest).toHaveLength(2);
			expect(resumedLatest[1].seq).toBeUndefined();
			// The source-gap payload must never be merged into set or latest values.
			expect(setVal).toEqual({ mode: 'a' });
			expect(latestVal).toEqual([{ n: 1 }]);

			answer(ws, resumedCrud[1], { ok: true, data: [{ id: 2 }], topic: 'items', merge: 'crud', key: 'id', seq: 10 });
			answer(ws, resumedSet[1], { ok: true, data: { mode: 'b' }, topic: 'items', merge: 'set', seq: 10 });
			answer(ws, resumedLatest[1], { ok: true, data: [{ n: 2 }], topic: 'items', merge: 'latest', seq: 10 });
			expect(value()).toEqual([{ id: 2 }]);
			expect(setVal).toEqual({ mode: 'b' });
			expect(latestVal).toEqual([{ n: 2 }]);
		} finally {
			offLatest();
			offSet();
			off();
		}
	});

	it('asks the server again for a complete source notice only, whatever the wire claims', async () => {
		const { ws, off, value } = await loadedStream();
		const notice = { topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, sourceGap: true };
		try {
			for (const wrong of [{ event: 'created' }, { seq: 1 }, { type: 'application' }, { id: 'm1' }, { epoch: 1 }, { data: null }, { data: ['pg'] }, { data: { source: ' ' } }, { data: { source: 'pg', reason: 7 } }, { j: -1 }, { j: 60001 }, { j: '100' }]) {
				ws.receive({ ...notice, ...wrong });
				await tick();
				expect(subscribes(ws, 'items/list'), JSON.stringify(wrong)).toHaveLength(1);
			}
			expect(value()).toEqual([{ id: 1 }]);
			ws.receive(notice);
			await expect.poll(() => subscribes(ws, 'items/list')).toHaveLength(2);
		} finally { off(); }
	});

	it('coalesces source notices and discards a snapshot superseded during its jitter window', async () => {
		const { ws, off, value } = await loadedStream();
		try {
			runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			sourceGap(ws, 1000);
			await vi.advanceTimersByTimeAsync(200);
			sourceGap(ws, 1000);
			await vi.advanceTimersByTimeAsync(300);
			const sent = subscribes(ws, 'items/list');
			expect(sent).toHaveLength(2);
			expect(sent[1].seq).toBeUndefined();
			sourceGap(ws, 1000);
			answer(ws, sent[1], { ok: true, data: [{ id: 2 }], topic: 'items', merge: 'crud', key: 'id', seq: 10 });
			expect(value()).toEqual([{ id: 1 }]);
			await vi.advanceTimersByTimeAsync(499);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(1);
			const resumed = subscribes(ws, 'items/list');
			expect(resumed).toHaveLength(3);
			expect(resumed[2].seq).toBeUndefined();
			answer(ws, resumed[2], { ok: true, data: [{ id: 3 }], topic: 'items', merge: 'crud', key: 'id', seq: 11 });
			expect(value()).toEqual([{ id: 3 }]);
		} finally { off(); }
	});

	it.each([false, true])('handles cached source notices on initial attach (fresh notice: %s)', async (freshNotice) => {
		const { ws, off } = await loadedStream();
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		// The first stream keeps the adapter's last topic event available to
		// the next subscriber. This notice predates the next stream's loader.
		sourceGap(ws, 1000);
		const late = client.__stream('items/late', { merge: 'crud', key: 'id' });
		let value;
		const offLate = late.subscribe((v) => { value = v; });
		try {
			await vi.advanceTimersByTimeAsync(0);
			const [initial] = subscribes(ws, 'items/late');
			answer(ws, initial, { attach: true, topic: 'items' });
			if (freshNotice) sourceGap(ws, 1000);
			answer(ws, initial, { ok: true, data: [{ id: 2 }], topic: 'items', merge: 'crud', key: 'id', seq: 10 });
			expect(value).toEqual(freshNotice ? undefined : [{ id: 2 }]);
			await vi.advanceTimersByTimeAsync(500);
			const requests = subscribes(ws, 'items/late');
			expect(requests).toHaveLength(freshNotice ? 2 : 1);
			if (freshNotice) {
				expect(requests[1].seq).toBeUndefined();
				answer(ws, requests[1], { ok: true, data: [{ id: 3 }], topic: 'items', merge: 'crud', key: 'id', seq: 11 });
				expect(value).toEqual([{ id: 3 }]);
			}
		} finally {
			offLate();
			off();
		}
	});

	it('ignores a cached source notice on fresh subscribe without early attach', async () => {
		const { ws, off } = await loadedStream();
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		sourceGap(ws, 1000);
		const late = client.__stream('items/late-no-attach', { merge: 'crud', key: 'id' });
		let value;
		const offLate = late.subscribe((v) => { value = v; });
		try {
			await vi.advanceTimersByTimeAsync(0);
			const [initial] = subscribes(ws, 'items/late-no-attach');
			answer(ws, initial, { ok: true, data: [{ id: 2 }], topic: 'items', merge: 'crud', key: 'id', seq: 10 });
			expect(value).toEqual([{ id: 2 }]);
			await vi.advanceTimersByTimeAsync(1000);
			expect(subscribes(ws, 'items/late-no-attach')).toHaveLength(1);
		} finally {
			offLate();
			off();
		}
	});

	it('rejects sequenced game frames, malformed payloads, and invalid jitter without clearing cursors', async () => {
		const { ws, off, value } = await loadedStream();
		const setStore = client.__stream('flag/custom', { merge: 'set' });
		const setSeen = [];
		const offSet = setStore.subscribe((v) => { setSeen.push(v); });
		const latestStore = client.__stream('feed/custom', { merge: 'latest' });
		let latestVal;
		const offLatest = latestStore.subscribe((v) => { latestVal = v; });
		try {
			await tick();
			answer(ws, subscribes(ws, 'flag/custom')[0], { ok: true, data: { mode: 'init' }, topic: 'items', merge: 'set', seq: 7, version: 'v7' });
			answer(ws, subscribes(ws, 'feed/custom')[0], { ok: true, data: [{ n: 0 }], topic: 'items', merge: 'latest', seq: 7, version: 'v7' });
			await tick();

			// Zero jitter delay so ordinary non-gap frames with a j field flush on the next tick.
			runtime.setRuntimeEnv({ rng: { float: () => 0 } });
			const invalidFrames = [
				// Sequenced game/replay fan-out carrying the same event name.
				{ topic: 'items', event: '__realtime.gap', data: { source: 'game' }, seq: 8 },
				// Malformed data shapes.
				{ topic: 'items', event: '__realtime.gap', data: null },
				{ topic: 'items', event: '__realtime.gap', data: ['bad'] },
				{ topic: 'items', event: '__realtime.gap', data: {} },
				{ topic: 'items', event: '__realtime.gap', data: { source: '   ' } },
				{ topic: 'items', event: '__realtime.gap', data: { source: 42 } },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'pg', reason: 123 } },
				// Out-of-range jitter bounds.
				{ topic: 'items', event: '__realtime.gap', data: { source: 'pg', tag: 'neg-j' }, j: -1 },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'pg', tag: 'big-j' }, j: 60001 }
			];
			for (const frame of invalidFrames) {
				ws.receive(frame);
			}
			await tick();
			await tick();

			expect(subscribes(ws, 'items/list')).toHaveLength(1);
			expect(subscribes(ws, 'flag/custom')).toHaveLength(1);
			expect(subscribes(ws, 'feed/custom')).toHaveLength(1);
			// Every rejected frame reached ordinary application delivery on set and latest.
			expect(setSeen.slice(-invalidFrames.length)).toEqual(invalidFrames.map((f) => f.data));
			expect(latestVal).toEqual([{ n: 0 }, ...invalidFrames.map((f) => f.data)]);

			// Real reconnect proves resume cursors were NOT dropped by any invalid frame.
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			ws.serverClose(1006);
			await vi.advanceTimersByTimeAsync(5000);
			const ws2 = MockWebSocket.sockets.at(-1);
			expect(ws2).not.toBe(ws);
			const [resumedCrud] = subscribes(ws2, 'items/list');
			const [resumedSet] = subscribes(ws2, 'flag/custom');
			expect(resumedCrud.seq).toBe(8);
			expect(resumedSet.seq).toBe(8);
			expect(resumedSet.version).toBe('v7');
			expect(value()).toEqual([{ id: 1 }]);
		} finally {
			offLatest();
			offSet();
			off();
		}
	});

	it('isolates valid source notices per topic and ignores notices on system topics', async () => {
		const { ws, off, value } = await loadedStream();
		const sysStore = client.__stream('sys/events', { merge: 'set' });
		let sysVal;
		const offSys = sysStore.subscribe((v) => { sysVal = v; });
		try {
			await tick();
			answer(ws, subscribes(ws, 'sys/events')[0], { ok: true, data: { ok: 1 }, topic: '__sys:feed', merge: 'set', seq: 3, version: 'v3' });
			await tick();

			runtime.setRuntimeEnv({ rng: { float: () => 0 } });
			// Valid notice for another topic must leave 'items' untouched.
			ws.receive({ topic: 'other', event: '__realtime.gap', data: { source: 'pg' } });
			// Notice on a __-prefixed system topic must not trigger a source-gap reload.
			ws.receive({ topic: '__sys:feed', event: '__realtime.gap', data: { source: 'pg' } });
			await tick();
			await tick();

			expect(subscribes(ws, 'items/list')).toHaveLength(1);
			expect(subscribes(ws, 'sys/events')).toHaveLength(1);
			expect(value()).toEqual([{ id: 1 }]);
			expect(sysVal).toEqual({ source: 'pg' });
		} finally {
			offSys();
			off();
		}
	});

	it('rejects control, typed, id-bearing, non-numeric metadata, epoch, and binary 0x03 frames', async () => {
		expect(adapter.features.sourceGap).toBe(true);
		const { ws, off, value } = await loadedStream();
		const setStore = client.__stream('flag/raw', { merge: 'set' });
		let setVal;
		const offSet = setStore.subscribe((v) => { setVal = v; });
		const latestStore = client.__stream('feed/raw', { merge: 'latest' });
		let latestVal;
		const offLatest = latestStore.subscribe((v) => { latestVal = v; });
		try {
			await tick();
			answer(ws, subscribes(ws, 'flag/raw')[0], { ok: true, data: { mode: 'init' }, topic: 'items', merge: 'set', seq: 7, version: 'v7' });
			answer(ws, subscribes(ws, 'feed/raw')[0], { ok: true, data: [{ n: 0 }], topic: 'items', merge: 'latest', seq: 7, version: 'v7' });
			await tick();

			const invalidRawFrames = [
				{ topic: 'items', event: '__realtime.gap', data: { source: 'typed-str' }, type: 'control' },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'typed-null' }, type: null },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'id-str' }, id: 'm1' },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'id-null' }, id: null },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'seq-null' }, seq: null },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'seq-str' }, seq: 'bad' },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'j-str' }, j: 'bad' },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'j-null' }, j: null },
				{ topic: 'items', event: '__realtime.gap', data: { source: 'epoch-num' }, epoch: 1 }
			];
			for (const frame of invalidRawFrames) {
				ws.receive(frame);
			}
			// Binary 0x03 game-lane frame carrying ['__realtime.gap', { source: 'binary-0x03' }] with seq=0.
			ws.receive({ type: 'wire-id', topic: 'items', id: 1 });
			ws.receiveBinary(buildGameLaneBinaryFrame(1, '__realtime.gap', 'binary-0x03'));
			await tick();
			await tick();

			expect(subscribes(ws, 'items/list')).toHaveLength(1);
			expect(subscribes(ws, 'flag/raw')).toHaveLength(1);
			expect(subscribes(ws, 'feed/raw')).toHaveLength(1);
			// Binary 0x03 frame decoded into ordinary delivery without triggering source-gap recovery.
			expect(setVal).toEqual({ source: 'binary-0x03' });
			expect(latestVal).toContainEqual({ source: 'epoch-num' });
			expect(latestVal).toContainEqual({ source: 'binary-0x03' });

			// Real reconnect proves resume cursors stayed intact across all rejected raw and binary frames.
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			runtime.setRuntimeEnv({ rng: { float: () => 0 } });
			ws.serverClose(1006);
			await vi.advanceTimersByTimeAsync(5000);
			const ws2 = MockWebSocket.sockets.at(-1);
			expect(ws2).not.toBe(ws);
			const [resumedCrud] = subscribes(ws2, 'items/list');
			const [resumedSet] = subscribes(ws2, 'flag/raw');
			expect(resumedCrud.seq).toBe(7);
			expect(resumedSet.seq).toBe(7);
			expect(resumedSet.version).toBe('v7');
			expect(value()).toEqual([{ id: 1 }]);
		} finally {
			offLatest();
			offSet();
			off();
		}
	});

	it('a marker that arrives after the re-snapshot was requested gets its own', async () => {
		const { ws, off } = await loadedStream();
		gap(ws);
		await tick();
		expect(subscribes(ws, 'items/list')).toHaveLength(2);
		gap(ws);
		await tick();
		const all = subscribes(ws, 'items/list');
		expect(all).toHaveLength(3);
		expect(all[2].seq).toBeUndefined();
		off();
	});

	it.each(['envelope', 'targeted'])('staggers snapshots and collapses %s gap markers inside the window', async kind => {
		const { ws, off } = await loadedStream();
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const marker = () => kind === 'envelope' ? gap(ws, 1000) :
			ws.receive({ topic: '__replay:items', event: 'gap', data: { lost: 1, jitterMs: 1000 } });
		marker();
		await vi.advanceTimersByTimeAsync(200);
		marker();
		// A live frame inside the window moves the cursor past the hole again.
		ws.receive({ topic: 'items', event: 'created', data: { id: 2 }, seq: 8 });
		await vi.advanceTimersByTimeAsync(299);
		expect(subscribes(ws, 'items/list')).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribes(ws, 'items/list')).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(2000);
		expect(subscribes(ws, 'items/list')).toHaveLength(2);
		expect(subscribes(ws, 'items/list')[1].seq).toBeUndefined();
		off();
	});

	it.each(['recover', 'exhaust', 'release', 'forbidden'])('spaces out retries of a busy targeted snapshot (%s)', async mode => {
		const { ws, off, value } = await loadedStream();
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		ws.receive({ topic: '__replay:items', event: 'gap', data: { lost: 1, jitterMs: 1000 } });
		const requests = () => subscribes(ws, 'items/list');
		await vi.advanceTimersByTimeAsync(500);
		const refuse = () => answer(ws, requests().at(-1), { ok: false, code: mode === 'forbidden' ? 'FORBIDDEN' : 'UNAVAILABLE', error: 'busy' });
		expect(requests()).toHaveLength(2);
		refuse();
		await vi.advanceTimersByTimeAsync(0);
		if (mode === 'release') off();
		let total = 2;
		if (mode === 'recover' || mode === 'exhaust') {
			for (const wait of [1500, 2500, 4500]) {
				await vi.advanceTimersByTimeAsync(wait - 1);
				expect(requests()).toHaveLength(total);
				await vi.advanceTimersByTimeAsync(1);
				expect(requests()).toHaveLength(++total);
				expect(requests().at(-1).seq).toBeUndefined();
				if (mode === 'recover') {
					answer(ws, requests().at(-1), { ok: true, data: [{ id: 8 }], topic: 'items', seq: 10 });
					break;
				}
				refuse();
			}
		}
		if (mode === 'exhaust') {
			// The view is open, so it goes on asking, further and further apart.
			for (const wait of [6000, 12000, 22500, 22500]) {
				await vi.advanceTimersByTimeAsync(wait - 1);
				expect(requests()).toHaveLength(total);
				await vi.advanceTimersByTimeAsync(1);
				expect(requests()).toHaveLength(++total);
				refuse();
			}
		} else {
			await vi.advanceTimersByTimeAsync(15000);
			expect(requests()).toHaveLength(total);
		}
		if (mode === 'recover') expect(value()).toEqual([{ id: 8 }]);
		if (mode !== 'release') off();
	});

	it.each(['recover', 'exhaust', 'forbidden'])('keeps a stream live whose page data differs while the server refuses the snapshot (%s)', async mode => {
		const { ws, off, store, value } = await loadedStream();
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const requests = () => subscribes(ws, 'items/list');
		const refuse = () => answer(ws, requests().at(-1), { ok: false, code: mode === 'forbidden' ? 'FORBIDDEN' : 'RATE_LIMITED', error: 'busy' });
		store.hydrate([{ id: 2 }]);
		await vi.advanceTimersByTimeAsync(0);
		expect(requests()).toHaveLength(2);
		refuse();
		for (const wait of { recover: [1500], exhaust: [1500, 2500, 4500], forbidden: [] }[mode]) {
			expect(store.status.current).toBe('connected');
			const before = requests().length;
			await vi.advanceTimersByTimeAsync(wait);
			expect(requests()).toHaveLength(before + 1);
			if (mode === 'exhaust') refuse();
		}
		if (mode !== 'recover') {
			const before = requests().length;
			await vi.advanceTimersByTimeAsync(mode === 'exhaust' ? 5999 : 15000);
			expect(requests()).toHaveLength(before);
			expect(store.status.current).toBe('error');
			store.hydrate([{ id: 3 }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(requests()).toHaveLength(before + 1);
		}
		answer(ws, requests().at(-1), { ok: true, data: [{ id: 8 }], topic: 'items', seq: 10 });
		ws.receive({ topic: 'items', event: 'created', data: { id: 9 }, seq: 11 });
		await vi.advanceTimersByTimeAsync(0);
		expect(value()).toEqual([{ id: 8 }, { id: 9 }]);
		expect(store.status.current).toBe('connected');
		off();
	});

	it('a released stream does not re-snapshot, and a marker seen earlier is not replayed to it', async () => {
		const { ws, off } = await loadedStream();
		// Another listener keeps the adapter's store for the marker topic, and
		// with it the last marker, alive across the release.
		const holder = adapter.on('__replay:items').subscribe(() => {});
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		gap(ws, 1000);
		off();
		await vi.advanceTimersByTimeAsync(1000);
		expect(subscribes(ws, 'items/list')).toHaveLength(1);
		// Subscribed again: one resume, which asks for a full snapshot since
		// the marker arrived after the last one.
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		const off2 = store.subscribe(() => {});
		await vi.advanceTimersByTimeAsync(0);
		const resumed = subscribes(ws, 'items/list');
		expect(resumed).toHaveLength(2);
		expect(resumed[1].seq).toBeUndefined();
		answer(ws, resumed[1], { ok: true, data: [{ id: 1 }], topic: 'items', merge: 'crud', key: 'id', seq: 12 });
		await vi.advanceTimersByTimeAsync(5000);
		expect(subscribes(ws, 'items/list')).toHaveLength(2);
		off2();
		holder();
	});

	// The frames a gap lost can be deletes as well as writes: the re-snapshot
	// has to replace the view, not merge into it.
	it.each([
		['gap', { lost: 1 }],
		['rehydrate', { epoch: 42 }]
	])('replaces stale rows with the authoritative snapshot after %s', async (event, data) => {
		const { ws, off, store, value } = await loadedStream(17);
		ws.receive({ topic: 'items', event: 'created', data: { id: 2 } });
		await tick();
		expect(value()).toEqual([{ id: 1 }, { id: 2 }]);
		ws.receive({ topic: '__replay:items', event, data });
		await tick();
		const again = subscribes(ws, 'items/list');
		expect(again).toHaveLength(2);
		expect(again[1].seq).toBeUndefined();
		expect(again[1].epoch).toBeUndefined();
		const seq = event === 'rehydrate' ? 1 : 10;
		const epoch = event === 'rehydrate' ? 42 : 17;
		const snapshot = { ok: true, data: [{ id: 1 }, { id: 3 }], topic: 'items', merge: 'crud', key: 'id', seq, epoch };
		answer(ws, again[1], snapshot);
		await tick();
		expect(value()).toEqual([{ id: 1 }, { id: 3 }]);
		off();
		await tick();
		let resumedValue;
		const stop = store.subscribe((v) => { resumedValue = v; });
		await tick();
		const resumed = subscribes(ws, 'items/list');
		expect(resumed).toHaveLength(3);
		expect(resumed[2]).toMatchObject({ seq, epoch });
		answer(ws, resumed[2], snapshot);
		ws.receive({ topic: 'items', event: 'updated', data: { id: 3, v: 1 }, seq: seq + 1 });
		await tick();
		expect(resumedValue).toEqual([{ id: 1 }, { id: 3, v: 1 }]);
		stop();
	});

	it('a duplicated or reordered live frame leaves the keyed view intact', async () => {
		const { ws, off, value } = await loadedStream();
		const created = { topic: 'items', event: 'created', data: { id: 2, v: 0 }, seq: 8 };
		ws.receive(created);
		ws.receive(created);
		await tick();
		expect(value()).toEqual([{ id: 1 }, { id: 2, v: 0 }]);
		// Two publishers' frames crossing on a cluster relay: seq 10 lands before 9.
		ws.receive({ topic: 'items', event: 'updated', data: { id: 1, v: 2 }, seq: 10 });
		ws.receive({ topic: 'items', event: 'updated', data: { id: 2, v: 1 }, seq: 9 });
		await tick();
		expect(value()).toEqual([{ id: 1, v: 2 }, { id: 2, v: 1 }]);
		// A gap marker after them still re-snapshots in full.
		gap(ws);
		await tick();
		const again = subscribes(ws, 'items/list');
		expect(again).toHaveLength(2);
		expect(again[1].seq).toBeUndefined();
		off();
	});

	it('a presence roster drops duplicate and overtaken updates and re-snapshots a lost leave away', async () => {
		const store = client.__stream('room/presence', { merge: 'presence' });
		let value;
		const off = store.subscribe((v) => { value = v; });
		await tick();
		await tick();
		const ws = MockWebSocket.sockets[0];
		answer(ws, subscribes(ws, 'room/presence')[0], {
			ok: true, data: [{ key: 'a', typing: false }, { key: 'b', typing: false }], topic: 'room', merge: 'presence', seq: 1
		});
		await tick();
		const update = (n, typing) => ws.receive({ topic: 'room', event: 'update', data: { key: 'b', typing, _p: 'pb', _n: n } });
		update(2, true);
		update(2, false);
		update(1, false);
		await tick();
		expect(value).toEqual([{ key: 'a', typing: false }, { key: 'b', typing: true }]);
		// Lost: b left, c joined.
		ws.receive({ topic: '__replay:room', event: 'gap', data: { lost: 2 } });
		await tick();
		const again = subscribes(ws, 'room/presence');
		expect(again).toHaveLength(2);
		expect(again[1].seq).toBeUndefined();
		answer(ws, again[1], { ok: true, data: [{ key: 'a', typing: false }, { key: 'c', typing: false }], topic: 'room', merge: 'presence', seq: 4 });
		await tick();
		expect(value).toEqual([{ key: 'a', typing: false }, { key: 'c', typing: false }]);
		off();
	});

	it('a set stream takes the re-snapshot value over a value the gap made stale', async () => {
		const store = client.__stream('flag/state', { merge: 'set' });
		let value;
		const off = store.subscribe((v) => { value = v; });
		await tick();
		await tick();
		const ws = MockWebSocket.sockets[0];
		answer(ws, subscribes(ws, 'flag/state')[0], { ok: true, data: { mode: 'a' }, topic: 'flag', merge: 'set', seq: 3 });
		await tick();
		ws.receive({ topic: '__replay:flag', event: 'gap', data: { lost: 1 } });
		await tick();
		const again = subscribes(ws, 'flag/state');
		expect(again).toHaveLength(2);
		expect(again[1].seq).toBeUndefined();
		answer(ws, again[1], { ok: true, data: { mode: 'c' }, topic: 'flag', merge: 'set', seq: 5 });
		await tick();
		expect(value).toEqual({ mode: 'c' });
		off();
	});

	it('preserves application dedup history when an oversized frame exceeds the retention weight cap', async () => {
		const store = client.__stream('items/list', { merge: 'latest', max: 20 });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			const ws = MockWebSocket.sockets[0];
			answer(ws, subscribes(ws, 'items/list')[0], { ok: true, data: [], topic: 'items', seq: 1, applicationSeq: true });
			ws.receive({ topic: 'items', event: 'push', data: 'first', seq: 10 });
			// Oversized payload (> 256 KB waiting weight cap) must be applied without poisoning or wiping remembered frames.
			const huge = 'x'.repeat(300 * 1024);
			ws.receive({ topic: 'items', event: 'push', data: huge, seq: 11 });
			ws.receive({ topic: 'items', event: 'push', data: 'third', seq: 12 });
			// Duplicate of seq 10 and seq 12 must still be suppressed.
			ws.receive({ topic: 'items', event: 'push', data: 'first', seq: 10 });
			ws.receive({ topic: 'items', event: 'push', data: 'third', seq: 12 });
			await tick();
			expect(store.current).toEqual(['first', huge, 'third']);
		} finally { off(); }
	});

	it('clears pending foreign-epoch checks on an uncounted loader fallback and stops resume state on fatal rejection', async () => {
		const { ws, off, store, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			// Trigger a foreign-epoch check (epoch 42 != 17) while an immediate gap forces an uncounted fallback response.
			ws.receive({ topic: 'items', event: 'created', data: { id: 2 }, seq: 2, epoch: 42 });
			gap(ws);
			await vi.advanceTimersByTimeAsync(0);
			const reqs = subscribes(ws, 'items/list');
			expect(reqs).toHaveLength(2);
			// Server answers with an uncounted snapshot (no seq, no epoch).
			answer(ws, reqs[1], { ok: true, data: [{ id: 10 }], topic: 'items' });
			// Pending askTimer from epoch 42 must have been cancelled (no spurious third subscribe).
			await vi.advanceTimersByTimeAsync(1000);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
			expect(value()).toEqual([{ id: 10 }]);

			// Establish a counted cursor, trigger a hole resume that receives a non-retried FORBIDDEN,
			// then recover cleanly via a gap resnapshot without stale pre-error buffered frames leaking through.
			gap(ws);
			await vi.advanceTimersByTimeAsync(0);
			answer(ws, subscribes(ws, 'items/list')[2], { ok: true, data: [{ id: 10 }], topic: 'items', seq: 10, epoch: 17 });
			ws.receive({ topic: 'items', event: 'created', data: { id: 12 }, seq: 12, epoch: 17 });
			await vi.advanceTimersByTimeAsync(350);
			expect(subscribes(ws, 'items/list')).toHaveLength(4);
			// Buffer a live frame during the in-flight resume, then fail the resume fatally.
			ws.receive({ topic: 'items', event: 'created', data: { id: 99 }, seq: 13, epoch: 17 });
			answer(ws, subscribes(ws, 'items/list')[3], { ok: false, code: 'FORBIDDEN', error: 'denied' });
			await vi.advanceTimersByTimeAsync(1000);
			expect(subscribes(ws, 'items/list')).toHaveLength(4);
			expect(store.status.current).toBe('error');
			// A subsequent full resnapshot starts clean (resuming was cleared so stale buffered id:99 is dropped).
			gap(ws);
			await vi.advanceTimersByTimeAsync(0);
			expect(subscribes(ws, 'items/list')).toHaveLength(5);
			answer(ws, subscribes(ws, 'items/list')[4], { ok: true, data: [{ id: 20 }], topic: 'items', seq: 20, epoch: 17 });
			await vi.advanceTimersByTimeAsync(0);
			expect(value()).toEqual([{ id: 20 }]);
		} finally { off(); }
	});

	it('does not overwrite a fresh new-epoch set snapshot with a stale folded old-epoch waiting buffer', async () => {
		const store = client.__stream('flag/state', { merge: 'set' });
		let value;
		const off = store.subscribe((v) => { value = v; });
		try {
			await tick(); await tick();
			vi.useFakeTimers();
			const ws = MockWebSocket.sockets[0];
			answer(ws, subscribes(ws, 'flag/state')[0], { ok: true, data: { mode: 'old-1' }, topic: 'flag', merge: 'set', seq: 5, epoch: 17 });
			// Trigger a hole resume so resuming=true; reject first attempt transiently so it schedules a retry.
			ws.receive({ topic: 'flag', event: 'set', data: { mode: 'hole' }, seq: 7, epoch: 17 });
			await vi.advanceTimersByTimeAsync(350);
			expect(subscribes(ws, 'flag/state')).toHaveLength(2);
			answer(ws, subscribes(ws, 'flag/state')[1], { ok: false, code: 'OVERLOADED', error: 'busy' });
			// Before the retry fires, >1024 consecutive old-epoch frames arrive and fold into a single buffered entry.
			for (let seq = 8; seq <= 1040; seq++) {
				ws.receive({ topic: 'flag', event: 'set', data: { mode: 'stale-old-epoch-' + seq }, seq, epoch: 17 });
			}
			// Retry fires while resuming=true and waiting=1 (folded=true, buffer[0].epoch=17).
			await vi.advanceTimersByTimeAsync(2500);
			const reqs = subscribes(ws, 'flag/state');
			expect(reqs).toHaveLength(3);
			// Authoritative loader snapshot arrives on a NEW epoch (42): the stale folded old-epoch frame must be discarded.
			answer(ws, reqs[2], { ok: true, data: { mode: 'fresh-new-epoch' }, topic: 'flag', merge: 'set', seq: 1, epoch: 42 });
			await vi.advanceTimersByTimeAsync(0);
			expect(value).toEqual({ mode: 'fresh-new-epoch' });
		} finally { off(); }
	});

	it('clears resume and foreign-epoch state on device-sleep timeout so later recovery starts clean', async () => {
		let nowMs = 1000;
		runtime.setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs } });
		const { ws, off, store, value } = await loadedStream(17);
		try {
			vi.useFakeTimers();
			// Foreign epoch puts crud stream into resuming=true, initialLoaded=false, askingEpochs={42}.
			ws.receive({ topic: 'items', event: 'created', data: { id: 99 }, seq: 2, epoch: 42 });
			await vi.advanceTimersByTimeAsync(200);
			expect(subscribes(ws, 'items/list')).toHaveLength(2);
			// Simulate device sleep exceeding Math.max(90000, timeout * 3) before timeout fires.
			nowMs += 120_000;
			await vi.advanceTimersByTimeAsync(35_000);
			expect(store.status.current).toBe('error');
			expect(store.error.current?.code).toBe('DISCONNECTED');
			// Subsequent resnapshot starts clean (stale id:99 from before sleep is dropped, and epoch 42 is not wedged in askingEpochs).
			gap(ws);
			await vi.advanceTimersByTimeAsync(0);
			expect(subscribes(ws, 'items/list')).toHaveLength(3);
			answer(ws, subscribes(ws, 'items/list')[2], { ok: true, data: [{ id: 10 }], topic: 'items', seq: 10, epoch: 17 });
			await vi.advanceTimersByTimeAsync(0);
			expect(value()).toEqual([{ id: 10 }]);
			// Epoch 42 can be probed again instead of being silently stuck in askingEpochs.
			ws.receive({ topic: 'items', event: 'created', data: { id: 11 }, seq: 3, epoch: 42 });
			await vi.advanceTimersByTimeAsync(200);
			expect(subscribes(ws, 'items/list')).toHaveLength(4);
		} finally { off(); }
	});

	it.each([true, false])('holds unconfirmed foreign-epoch crud frames during resolve until confirmed (same buffer: %s)', async retained => {
		const store = client.__stream('items/list', { merge: 'crud', key: 'id' });
		const off = store.subscribe(() => {});
		try {
			await tick(); await tick();
			vi.useFakeTimers();
			const ws = MockWebSocket.sockets[0];
			const first = subscribes(ws, 'items/list')[0];
			answer(ws, first, { attach: true, topic: 'items' });
			// Unseen foreign-epoch frame arrives while the initial subscribe is in flight.
			ws.receive({ topic: 'items', event: 'created', data: { id: 99 }, seq: 2, epoch: 42 });
			ws.receive({ topic: 'items', event: 'created', data: { id: 8 }, seq: 8, epoch: 17 });
			answer(ws, first, { ok: true, data: [{ id: 1 }], topic: 'items', merge: 'crud', key: 'id', seq: 7, epoch: 17 });
			// Unconfirmed epoch-42 row must NOT be merged into the epoch-17 crud view before confirmation.
			expect(store.current.map(row => row.id)).toEqual([1]);
			await vi.advanceTimersByTimeAsync(200);
			const reqs = subscribes(ws, 'items/list');
			expect(reqs).toHaveLength(2);
			expect(reqs[1]).toMatchObject({ seq: 7, epoch: 17 });
			if (retained) {
				answer(ws, reqs[1], {
					ok: true, topic: 'items', replay: true, seq: 8, epoch: 17,
					data: [{ event: 'created', data: { id: 8 }, seq: 8 }]
				});
				expect(store.current.map(row => row.id)).toEqual([1, 99, 8]);
			} else {
				answer(ws, reqs[1], { ok: true, topic: 'items', replay: false, seq: 1, epoch: 42, data: [{ id: 50 }] });
				expect(store.current.map(row => row.id)).toEqual([50]);
			}
		} finally { off(); }
	});
});

// With randomness at one half the waits are 1.5 times 250, 500, 1000, 2000, 4000 ... ms.
describe('a subscribe the server refuses for the moment', () => {
	const busy = { ok: false, code: 'OVERLOADED', error: 'busy' };
	const now = () => MockWebSocket.sockets.at(-1);
	const asked = () => subscribes(now(), 'items/list');
	const reply = (data) => answer(now(), asked().at(-1), { topic: 'items', merge: 'crud', key: 'id', ...data });
	/** The next question leaves after exactly `wait` ms. */
	async function asksAfter(wait) {
		const before = asked().length;
		await vi.advanceTimersByTimeAsync(wait - 1);
		expect(asked()).toHaveLength(before);
		await vi.advanceTimersByTimeAsync(1);
		expect(asked()).toHaveLength(before + 1);
		return asked().at(-1);
	}
	async function mounted(epoch) {
		const stream = await loadedStream(epoch);
		runtime.setRuntimeEnv({ rng: { float: () => 0.5 } });
		vi.useFakeTimers();
		return stream;
	}
	const reload = async () => { sourceGap(now()); await vi.advanceTimersByTimeAsync(0); };

	it('shows live events meanwhile and still loads in full', async () => {
		const { off, value } = await mounted(17);
		await reload();
		reply(busy);
		now().receive({ topic: 'items', event: 'created', data: { id: 9 }, seq: 9, epoch: 17 });
		await vi.advanceTimersByTimeAsync(0);
		expect(value().map((row) => row.id)).toEqual([1, 9]);
		const request = await asksAfter(375);
		expect(request.seq).toBeUndefined();
		reply({ ok: true, data: [{ id: 8 }, { id: 9 }], seq: 9, epoch: 17 });
		expect(value().map((row) => row.id)).toEqual([8, 9]);
		off();
	});

	it('shows live events again after more arrived than it can keep', async () => {
		const { off, value } = await mounted(17);
		await reload();
		for (let id = 100; id < 1200; id++) now().receive({ topic: 'items', event: 'created', data: { id }, seq: id, epoch: 17 });
		reply(busy);
		now().receive({ topic: 'items', event: 'created', data: { id: 1200 }, seq: 1200, epoch: 17 });
		await vi.advanceTimersByTimeAsync(0);
		expect(value().map((row) => row.id)).toEqual([1, 1200]);
		// Another notice during the wait leads to a reload like the first one.
		await reload();
		reply(busy);
		now().receive({ topic: 'items', event: 'created', data: { id: 1201 }, seq: 1201, epoch: 17 });
		await vi.advanceTimersByTimeAsync(0);
		expect(value().map((row) => row.id)).toEqual([1, 1200, 1201]);
		off();
	});

	it.each(['a new connection', 'a new view', 'an answer without changes'])('starts over with short waits after %s', async (what) => {
		const { ws, off, store } = await mounted(17);
		let stop = off;
		await reload();
		for (const wait of [375, 750, 1500]) { reply(busy); await asksAfter(wait); }
		if (what === 'a new connection') {
			ws.serverClose(1006);
			await vi.advanceTimersByTimeAsync(5000);
			expect(now()).not.toBe(ws);
		} else if (what === 'a new view') {
			stop();
			await vi.advanceTimersByTimeAsync(0);
			stop = store.subscribe(() => {});
			await vi.advanceTimersByTimeAsync(0);
		} else {
			reply({ ok: true, data: [], unchanged: true, version: 1 });
			await reload();
		}
		reply(busy);
		await asksAfter(375);
		stop();
	});

	it('subscribes at once on every connection after one that answered', async () => {
		const { off } = await mounted();
		for (let drop = 0; drop < 5; drop++) {
			const before = now();
			before.serverClose(1006);
			while (now() === before) await vi.advanceTimersByTimeAsync(100);
			await vi.advanceTimersByTimeAsync(0);
			expect(asked()).toHaveLength(1);
			reply(busy);
		}
		off();
	});

	it('shows a question without an answer at once, with live events, and goes on asking', async () => {
		const { off, store, value } = await mounted(17);
		await reload();
		reply(busy);
		await asksAfter(375);
		expect(store.error.current).toBe(null);
		await vi.advanceTimersByTimeAsync(30000);
		expect(store.error.current).toMatchObject({ code: 'TIMEOUT' });
		now().receive({ topic: 'items', event: 'created', data: { id: 9 } });
		await vi.advanceTimersByTimeAsync(0);
		expect(value().map((row) => row.id)).toEqual([1, 9]);
		await asksAfter(750);
		reply({ ok: true, data: [{ id: 2 }] });
		expect([store.error.current, value()]).toEqual([null, [{ id: 2 }]]);
		off();
	});

	it.each(['refused', 'not answered'])('keeps long waits after three questions about a hole were %s', async (how) => {
		const { off, store } = await mounted(17);
		now().receive({ topic: 'items', event: 'created', data: { id: 9 }, seq: 9, epoch: 17 });
		const end = () => how === 'refused' ? reply(busy) : vi.advanceTimersByTimeAsync(30000);
		await asksAfter(225);
		for (const wait of [1500, 2500, 4500]) { await end(); await asksAfter(wait); }
		await end();
		expect(store.error.current).toMatchObject({ code: how === 'refused' ? 'OVERLOADED' : 'TIMEOUT' });
		expect((await asksAfter(6000)).seq).toBe(7);
		off();
	});

	it('counts as settled while it shows its error', async () => {
		const { off, store } = await mounted();
		const seen = [];
		const stop = client.quiescent.subscribe((v) => { seen.push(v); });
		await reload();
		reply({ ...busy, retryAfter: 5000 });
		expect(store.status.current).toBe('error');
		expect(seen.splice(0).at(-1)).toBe(true);
		await asksAfter(5125);
		reply(busy);
		expect(seen).toEqual([]);
		store.hydrate([{ id: 5 }]);
		await vi.advanceTimersByTimeAsync(0);
		for (const wait of [1500, 2500, 4500]) { reply(busy); await asksAfter(wait); }
		reply(busy);
		expect(client.quiescent.current).toBe(true);
		stop(); off();
	});

	it('keeps to retryAfter while the page shows the fallback of a breaker', async () => {
		const { off, value } = await mounted();
		await reload();
		reply({ ok: true, data: [], degraded: true, degradedRetry: true });
		await asksAfter(2250);
		reply({ ...busy, code: 'RATE_LIMITED', retryAfter: 20000 });
		expect(value()).toEqual([{ id: 1 }]);
		await asksAfter(21500);
		off();
	});

	it('waits for a very long retryAfter', async () => {
		const { off } = await mounted();
		await reload();
		reply({ ...busy, retryAfter: 1e12 });
		const before = asked().length;
		await vi.advanceTimersByTimeAsync(60000);
		expect(asked()).toHaveLength(before);
		off();
	});
});
