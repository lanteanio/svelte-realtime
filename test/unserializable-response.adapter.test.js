import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { get } from 'svelte/store';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __rpc, __binaryRpc, __upload, __stream, batch, RpcError } from '../src/client.js';
import {
	live,
	LiveError,
	realtime,
	createMessage,
	handleRpc,
	__register,
	__registerDerived,
	__registerGuard,
	_prepareHmr,
	_resetLifecycle,
	_resetMiddleware,
	setOperationalEventSink
} from '../src/server.js';
import { _findUnserializableLocation, _serializationError } from '../src/server/response-serialize.js';
import { state } from '../src/server/state.js';
import { mockPlatform } from './helpers/mock-platform.js';

const execFileAsync = promisify(execFile);
const enc = new TextEncoder();

let server;
let connection;
let restoreSink;
let events = [];
let onErrors = [];
const stops = [];
const rawSockets = [];

async function startServer(extraOptions = {}) {
	_resetLifecycle();
	const onError = (path, err, ctx) => {
		onErrors.push({ path, err, ctx });
	};
	const hooks = realtime({
		message: createMessage({ onError }),
		...extraOptions
	});
	server = await createTestServer({
		handler: {
			...hooks,
			upgrade() { return { id: 'user-1', name: 'Alice' }; }
		}
	});
	connection = connect({ url: server.wsUrl });
	await expect.poll(() => get(connection.status), { timeout: 4000 }).toBe('open');
	return hooks;
}

function makeCycle() {
	const obj = { label: 'root' };
	obj.self = obj;
	return obj;
}

function makeThrowingToJson() {
	return {
		item: {
			toJSON() {
				throw new Error('custom toJSON failure');
			}
		}
	};
}

function encodeBinaryRpcFrame(rpc, id, payloadBytes) {
	const header = enc.encode(JSON.stringify({ rpc, id }));
	const out = new Uint8Array(3 + header.length + payloadBytes.length);
	out[0] = 0x00;
	out[1] = (header.length >> 8) & 0xff;
	out[2] = header.length & 0xff;
	out.set(header, 3);
	out.set(payloadBytes, 3 + header.length);
	return out;
}

function encodeUploadChunk0(streamId, path, payloadBytes) {
	const header = enc.encode(JSON.stringify({ path, args: [] }));
	const out = new Uint8Array(12 + header.length + payloadBytes.length);
	const view = new DataView(out.buffer);
	out[0] = 0x01;
	out[1] = 0x03; // hasArgs | isLast
	view.setUint32(2, streamId);
	view.setUint32(6, 0);
	view.setUint16(10, header.length);
	out.set(header, 12);
	out.set(payloadBytes, 12 + header.length);
	return out;
}

beforeEach(() => {
	events = [];
	onErrors = [];
	state.metricsInstruments = null;
	restoreSink = setOperationalEventSink((record) => {
		events.push(record);
	});
	_resetLifecycle();
	_prepareHmr();
});

afterEach(async () => {
	for (const stop of stops.splice(0)) stop();
	for (const ws of rawSockets.splice(0)) { try { ws.close(); } catch {} }
	connection?.close();
	connection = null;
	await server?.close();
	server = null;
	state.metricsInstruments = null;
	restoreSink?.();
	restoreSink = null;
	_prepareHmr();
});

describe('unserializable RPC, binary RPC, stream and upload responses', () => {
	it('rejects single text RPCs (plain and guarded) with INTERNAL_ERROR within 1 s for BigInt, cycles and throwing toJSON', async () => {
		__register('unser/bigint', live(async () => [{ total: 1 }, { total: 2 }, { total: 3 }, { total: 4n }]));
		__register('unser/cycle', live(async () => makeCycle()));
		__register('unser/keyed', live(async () => {
			const byUser = { DO_NOT_LEAK: {} };
			byUser.DO_NOT_LEAK.friends = byUser;
			return byUser;
		}));
		__register('unser/tojson', live(async () => makeThrowingToJson()));
		__register('unser/live-err', live(async () => {
			const err = new LiveError('VALIDATION', 'bad issues');
			err.issues = [{ big: 7n }];
			throw err;
		}));
		__registerGuard('guarded', async () => {});
		__register('guarded/bigint', live(async () => ({ secret: 'DO_NOT_LEAK', count: 99n })));

		await startServer();

		const cases = [
			['unser/bigint', '[3].total'],
			['unser/cycle', 'self'],
			['unser/keyed', 'DO_NOT_LEAK.friends'],
			['unser/tojson', 'item'],
			['unser/live-err', 'issues[0].big'],
			['guarded/bigint', 'count']
		];

		for (const [path, expectedLocation] of cases) {
			const call = __rpc(path);
			const t0 = performance.now();
			let caught;
			try {
				await call.fresh();
			} catch (err) {
				caught = err;
			}
			const elapsed = performance.now() - t0;
			expect(elapsed).toBeLessThan(1000);
			expect(caught).toBeInstanceOf(RpcError);
			expect(caught.code).toBe('INTERNAL_ERROR');
			expect(caught.message).toBe('Internal server error');

			const matchingEvents = events.filter(
				(e) => e.event === 'rpc.response.unserializable' && e.attributes?.path === path
			);
			expect(matchingEvents).toHaveLength(1);
			expect(matchingEvents[0].severity).toBe('error');
			expect(typeof matchingEvents[0].attributes.reason).toBe('string');
			expect(typeof matchingEvents[0].attributes.requestId).toBe('string');
			expect(matchingEvents[0].attributes.location).toBe(expectedLocation);
			expect(matchingEvents[0].attributes.reason).not.toContain('DO_NOT_LEAK');

			const matchingOnErrors = onErrors.filter((entry) => entry.path === path);
			expect(matchingOnErrors).toHaveLength(1);
			expect(matchingOnErrors[0].err).toBeInstanceOf(Error);
			expect(matchingOnErrors[0].ctx).toBeTruthy();
		}
	});

	it('rejects binary RPCs with INTERNAL_ERROR within 1 s and preserves requestId on the wire', async () => {
		__register('bin/bigint', live.binary(async (_ctx, buf) => ({ bytes: buf.byteLength, id: 12n })));
		__register('bin/cycle', live.binary(async () => makeCycle()));
		__register('bin/tojson', live.binary(async () => makeThrowingToJson()));

		await startServer();

		for (const [path, expectedLocation] of [
			['bin/bigint', 'id'],
			['bin/cycle', 'self'],
			['bin/tojson', 'item']
		]) {
			const call = __binaryRpc(path);
			const t0 = performance.now();
			let caught;
			try {
				await call(new Uint8Array([1, 2, 3]));
			} catch (err) {
				caught = err;
			}
			expect(performance.now() - t0).toBeLessThan(1000);
			expect(caught).toBeInstanceOf(RpcError);
			expect(caught.code).toBe('INTERNAL_ERROR');
			expect(caught.message).toBe('Internal server error');

			const matching = events.filter(
				(e) => e.event === 'rpc.response.unserializable' && e.attributes?.path === path
			);
			expect(matching).toHaveLength(1);
			expect(matching[0].severity).toBe('error');
			expect(matching[0].attributes.location).toBe(expectedLocation);
			expect(onErrors.some((entry) => entry.path === path)).toBe(true);
		}

		// Verify the wire envelope keeps requestId.
		const ws = new WebSocket(server.wsUrl);
		rawSockets.push(ws);
		const received = [];
		ws.addEventListener('message', (ev) => {
			if (typeof ev.data === 'string') received.push(JSON.parse(ev.data));
		});
		await expect.poll(() => ws.readyState, { timeout: 3000 }).toBe(WebSocket.OPEN);
		ws.send(encodeBinaryRpcFrame('bin/bigint', 'bin-req-42', new Uint8Array([9])));
		await expect.poll(
			() => received.some((f) => f.topic === '__rpc' && f.event === 'bin-req-42'),
			{ timeout: 2000 }
		).toBe(true);
		expect(received.find((f) => f.topic === '__rpc' && f.event === 'bin-req-42').data).toMatchObject({
			ok: false,
			code: 'INTERNAL_ERROR',
			error: 'Internal server error',
			requestId: 'bin-req-42'
		});
	});

	it('rejects upload answers with INTERNAL_ERROR within 1 s and preserves requestId on the wire', async () => {
		__register('up/bigint', live.upload(async (ctx) => {
			for await (const _chunk of ctx.stream) { /* drain */ }
			return { uploadedId: 42n };
		}));
		__register('up/cycle', live.upload(async (ctx) => {
			for await (const _chunk of ctx.stream) { /* drain */ }
			return makeCycle();
		}));
		__register('up/tojson', live.upload(async (ctx) => {
			for await (const _chunk of ctx.stream) { /* drain */ }
			return makeThrowingToJson();
		}));

		await startServer();

		for (const [path, expectedLocation] of [
			['up/bigint', 'uploadedId'],
			['up/cycle', 'self'],
			['up/tojson', 'item']
		]) {
			const uploadFn = __upload(path);
			const t0 = performance.now();
			let caught;
			try {
				await uploadFn(new Uint8Array([10, 20, 30]));
			} catch (err) {
				caught = err;
			}
			expect(performance.now() - t0).toBeLessThan(1000);
			expect(caught).toBeInstanceOf(RpcError);
			expect(caught.code).toBe('INTERNAL_ERROR');
			expect(caught.message).toBe('Internal server error');

			const matching = events.filter(
				(e) => e.event === 'rpc.response.unserializable' && e.attributes?.path === path
			);
			expect(matching).toHaveLength(1);
			expect(matching[0].severity).toBe('error');
			expect(matching[0].component).toBe('server.upload');
			expect(matching[0].attributes.location).toBe(expectedLocation);
			expect(onErrors.some((entry) => entry.path === path)).toBe(true);
		}

		// Verify wire upload reply keeps streamIdHex as requestId.
		const ws = new WebSocket(server.wsUrl);
		rawSockets.push(ws);
		const received = [];
		ws.addEventListener('message', (ev) => {
			if (typeof ev.data === 'string') received.push(JSON.parse(ev.data));
		});
		await expect.poll(() => ws.readyState, { timeout: 3000 }).toBe(WebSocket.OPEN);
		ws.send(encodeUploadChunk0(0x0000002a, 'up/bigint', new Uint8Array([1, 2])));
		await expect.poll(
			() => received.some((f) => f.topic === '__upload' && f.event === '0000002a' && f.data?.ok === false),
			{ timeout: 2000 }
		).toBe(true);
		expect(received.find((f) => f.topic === '__upload' && f.event === '0000002a' && f.data?.ok === false).data).toMatchObject({
			ok: false,
			code: 'INTERNAL_ERROR',
			error: 'Internal server error',
			requestId: '0000002a'
		});
	});

	it('isolates failing members in batch() (parallel and sequential) so sibling calls resolve', async () => {
		__register('b/ok1', live(async (_ctx, v) => ({ ok: 1, v })));
		__register('b/bad', live(async () => ({ id: 77n })));
		__register('b/ok2', live(async (_ctx, v) => ({ ok: 2, v })));

		await startServer();

		const ok1 = __rpc('b/ok1');
		const bad = __rpc('b/bad');
		const ok2 = __rpc('b/ok2');

		for (const opts of [undefined, { sequential: true }]) {
			const t0 = performance.now();
			let p1;
			let p2;
			let p3;
			const batchPromise = batch(() => [p1 = ok1.fresh('a'), p2 = bad.fresh(), p3 = ok2.fresh('c')], opts);
			batchPromise.catch(() => {});
			const settled = await Promise.allSettled([p1, p2, p3]);
			expect(performance.now() - t0).toBeLessThan(1000);
			expect(settled[0]).toEqual({ status: 'fulfilled', value: { ok: 1, v: 'a' } });
			expect(settled[2]).toEqual({ status: 'fulfilled', value: { ok: 2, v: 'c' } });
			expect(settled[1].status).toBe('rejected');
			expect(settled[1].reason).toBeInstanceOf(RpcError);
			expect(settled[1].reason.code).toBe('INTERNAL_ERROR');
			expect(settled[1].reason.message).toBe('Internal server error');
		}

		const badEvents = events.filter((e) => e.event === 'rpc.response.unserializable');
		expect(badEvents).toHaveLength(2);
		expect(badEvents.every((e) => e.attributes.path === 'b/bad' && e.attributes.location === 'id')).toBe(true);
		expect(onErrors.filter((e) => e.path === 'b/bad')).toHaveLength(2);
	});

	it('loads the other four streams opened in one tick when one loader returns a BigInt, and rolls back its topic', async () => {
		const s1 = live.stream('page:items', async () => [{ id: 1, name: 'one' }]);
		const sBad = live.stream('page:bad', async () => [{ total: 1 }, { total: 2 }, { total: 3 }, { total: 4n }]);
		const sDerived = live.derived(['page:items'], async () => ({ count: 1 }), { merge: 'set' });
		const sRoom = live.room({
			topic: (_ctx, roomId) => `page:room:${roomId}`,
			init: async () => [{ id: 'm1', body: 'hi' }],
			presence: (ctx) => ({ name: ctx.user.name })
		});
		const s5 = live.stream('page:notes', async () => [{ id: 'n1', text: 'hello' }]);

		__register('page/s1', s1);
		__register('page/bad', sBad);
		__registerDerived('page/derived', sDerived);
		__register('page/derived', sDerived);
		__register('page/room', sRoom.__dataStream);
		__register('page/room/__presence', sRoom.__presenceStream);
		__register('page/s5', s5);

		await startServer();

		// Open all six streams synchronously in the same tick so they share one subscribe batch
		// (data stream, bad BigInt stream, derived stream, room data + room presence, notes stream).
		const st1 = __stream('page/s1', { merge: 'crud' });
		const stBad = __stream('page/bad', { merge: 'crud' });
		const stDerived = __stream('page/derived', { merge: 'set' });
		const stRoom = __stream('page/room', { merge: 'crud' }, true)('r1');
		const stRoomPresence = __stream('page/room/__presence', { merge: 'presence' }, true)('r1');
		const st5 = __stream('page/s5', { merge: 'crud' });

		stops.push(
			st1.subscribe(() => {}),
			stBad.subscribe(() => {}),
			stDerived.subscribe(() => {}),
			stRoom.subscribe(() => {}),
			stRoomPresence.subscribe(() => {}),
			st5.subscribe(() => {})
		);

		const t0 = performance.now();
		await expect.poll(() => get(st1), { timeout: 2000 }).toEqual([{ id: 1, name: 'one' }]);
		await expect.poll(() => get(stDerived), { timeout: 2000 }).toEqual({ count: 1 });
		await expect.poll(() => get(stRoom), { timeout: 2000 }).toEqual([{ id: 'm1', body: 'hi' }]);
		await expect.poll(() => get(stRoomPresence), { timeout: 2000 }).toEqual([expect.objectContaining({ key: 'user-1', data: { name: 'Alice' } })]);
		await expect.poll(() => get(st5), { timeout: 2000 }).toEqual([{ id: 'n1', text: 'hello' }]);
		await expect.poll(() => get(stBad.error)?.code, { timeout: 2000 }).toBe('INTERNAL_ERROR');
		expect(performance.now() - t0).toBeLessThan(1500);

		// The bad stream must have released its topic membership on the server.
		expect(server.platform.subscribers('page:bad')).toBe(0);
		expect(server.platform.subscribers('page:items')).toBe(1);
		expect(server.platform.subscribers('page:room:r1')).toBe(1);
		expect(server.platform.subscribers('page:room:r1:presence')).toBe(1);

		const badEv = events.filter((e) => e.event === 'rpc.response.unserializable');
		expect(badEv).toHaveLength(1);
		expect(badEv[0].attributes.path).toBe('page/bad');
		expect(badEv[0].attributes.location).toBe('[3].total');
		expect(onErrors.filter((e) => e.path === 'page/bad')).toHaveLength(1);
	});

	it('leaves its topic on standalone and batched stream failures so later publishes send no frame to the socket', async () => {
		__register('solo/bad', live.stream('solo:bad-topic', async () => ({ id: 5n }), { merge: 'set' }));
		__register('solo/good', live.stream('solo:good-topic', async () => ({ ok: true }), { merge: 'set' }));
		__register('batch/bad', live.stream('batch:bad-topic', async () => ({ id: 6n }), { merge: 'set' }));

		await startServer();

		// Use a raw WebSocket so we can inspect every single wire frame delivered to the socket.
		const ws = new WebSocket(server.wsUrl);
		rawSockets.push(ws);
		const received = [];
		ws.addEventListener('message', (ev) => {
			if (typeof ev.data === 'string') received.push(JSON.parse(ev.data));
		});
		await expect.poll(() => ws.readyState, { timeout: 3000 }).toBe(WebSocket.OPEN);

		// 1. Standalone stream subscribe returning BigInt
		ws.send(JSON.stringify({ rpc: 'solo/bad', id: 's-1', args: [], stream: true }));
		await expect.poll(
			() => received.some((f) => f.topic === '__rpc' && f.event === 's-1'),
			{ timeout: 2000 }
		).toBe(true);
		const soloReply = received.find((f) => f.topic === '__rpc' && f.event === 's-1');
		expect(soloReply.data).toMatchObject({
			id: 's-1',
			ok: false,
			code: 'INTERNAL_ERROR',
			error: 'Internal server error',
			requestId: 's-1'
		});
		expect(server.platform.subscribers('solo:bad-topic')).toBe(0);

		// 2. Batch subscribe with one bad stream and one good stream
		ws.send(JSON.stringify({
			batch: [
				{ rpc: 'batch/bad', id: 'sb-1', args: [], stream: true },
				{ rpc: 'solo/good', id: 'sb-2', args: [], stream: true }
			]
		}));
		await expect.poll(
			() => received.some((f) => f.topic === '__rpc' && f.event === '__batch'),
			{ timeout: 2000 }
		).toBe(true);
		const batchReply = received.find((f) => f.topic === '__rpc' && f.event === '__batch');
		expect(batchReply.data.batch[0]).toMatchObject({
			id: 'sb-1',
			ok: false,
			code: 'INTERNAL_ERROR',
			error: 'Internal server error',
			requestId: 'sb-1'
		});
		expect(batchReply.data.batch[1]).toMatchObject({
			id: 'sb-2',
			ok: true,
			data: { ok: true }
		});
		expect(server.platform.subscribers('batch:bad-topic')).toBe(0);
		expect(server.platform.subscribers('solo:good-topic')).toBe(1);

		// 3. Publish to both rolled-back topics and the good topic as a fence.
		received.length = 0;
		server.platform.publish('solo:bad-topic', 'set', { leaked: 1 });
		server.platform.publish('batch:bad-topic', 'set', { leaked: 2 });
		server.platform.publish('solo:good-topic', 'set', { fence: true });

		await expect.poll(
			() => received.some((f) => f.topic === 'solo:good-topic' && f.data?.fence === true),
			{ timeout: 2000 }
		).toBe(true);
		expect(received.some((f) => f.topic === 'solo:bad-topic')).toBe(false);
		expect(received.some((f) => f.topic === 'batch:bad-topic')).toBe(false);
	});

	it('passes the context to onUnsubscribe for a stream whose answer cannot be sent, without onError too', async () => {
		const left = [];
		__register('hook/bad', live.stream('hook:bad-topic', async () => ({ id: 7n }), {
			merge: 'set',
			onUnsubscribe(ctx, topic, remaining) { left.push({ user: ctx?.user?.id, topic, remaining }); }
		}));
		await startServer({ message: createMessage({}) });

		const ws = new WebSocket(server.wsUrl);
		rawSockets.push(ws);
		await expect.poll(() => ws.readyState, { timeout: 3000 }).toBe(WebSocket.OPEN);

		const open = (id) => ({ rpc: 'hook/bad', id, args: [], stream: true });
		const frames = [open('h-1'), { batch: [open('h-2')] }, { batch: [open('h-3')], sequential: true }];
		for (const [i, frame] of frames.entries()) {
			ws.send(JSON.stringify(frame));
			await expect.poll(() => left.length, { timeout: 2000 }).toBe(i + 1);
		}
		expect(left).toEqual(frames.map(() => ({ user: 'user-1', topic: 'hook:bad-topic', remaining: 0 })));
		expect(server.platform.subscribers('hook:bad-topic')).toBe(0);
	});

	it('keeps topic membership for a surviving sibling stream sharing the same topic when another stream fails', async () => {
		__register('shared/good', live.stream('shared:topic', async () => ({ ok: true }), { merge: 'set' }));
		__register('shared/bad', live.stream('shared:topic', async () => ({ bad: 1n }), { merge: 'set' }));

		await startServer();

		const good = __stream('shared/good', { merge: 'set' });
		const bad = __stream('shared/bad', { merge: 'set' });
		stops.push(good.subscribe(() => {}), bad.subscribe(() => {}));

		await expect.poll(() => get(good), { timeout: 2000 }).toEqual({ ok: true });
		await expect.poll(() => get(bad.error)?.code, { timeout: 2000 }).toBe('INTERNAL_ERROR');
		expect(server.platform.subscribers('shared:topic')).toBe(1);

		server.platform.publish('shared:topic', 'set', { updated: true });
		await expect.poll(() => get(good), { timeout: 2000 }).toEqual({ updated: true });
	});

	it('records per-member delivery metrics when a batch recovers from an unserializable entry', async () => {
		const deliveries = [];
		const noop = { inc() {}, dec() {}, set() {}, observe() {} };
		live.metrics({
			counter(spec) {
				if (spec.name === 'svelte_realtime_rpc_delivery_total') {
					return { inc(labels) { deliveries.push(labels); } };
				}
				return noop;
			},
			gauge() { return noop; },
			histogram() { return noop; }
		});

		__register('m/good', live(async () => 'ok'));
		__register('m/bad', live(async () => 1n));

		await startServer();

		const good = __rpc('m/good');
		const bad = __rpc('m/bad');
		let p1;
		let p2;
		const bp = batch(() => [p1 = good.fresh(), p2 = bad.fresh()]);
		bp.catch(() => {});
		const settled = await Promise.allSettled([p1, p2]);
		expect(settled[0]).toEqual({ status: 'fulfilled', value: 'ok' });
		expect(settled[1].status).toBe('rejected');
		expect(deliveries).toEqual([
			{ path: 'm/good', outcome: 'delivered' },
			{ path: 'm/bad', outcome: 'exception' }
		]);
	});

	it.each([{ done: true }, { total: 5n }])('emits no event, calls no onError and writes no log line when the socket closes mid-call (%o)', async result => {
		const started = Promise.withResolvers();
		const release = Promise.withResolvers();
		__register('slow/ok', live(async () => {
			started.resolve();
			await release.promise;
			return result;
		}));

		await startServer();

		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const ws = new WebSocket(server.wsUrl);
			rawSockets.push(ws);
			await expect.poll(() => ws.readyState, { timeout: 3000 }).toBe(WebSocket.OPEN);
			// Both `connection` from startServer() and `ws` are open now.
			await expect.poll(() => server.platform.connections, { timeout: 3000 }).toBe(2);

			ws.send(JSON.stringify({ rpc: 'slow/ok', id: 'c-1', args: [] }));
			await started.promise;

			// Close `ws` while the handler is still running.
			ws.close();
			await expect.poll(() => ws.readyState, { timeout: 3000 }).toBe(WebSocket.CLOSED);
			await expect.poll(() => server.platform.connections, { timeout: 3000 }).toBe(1);

			release.resolve();
			await new Promise((r) => setTimeout(r, 80));

			expect(events).toEqual([]);
			expect(onErrors).toEqual([]);
			expect(warnSpy).not.toHaveBeenCalled();
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it('emits nothing and does not call onError when a transport throws on a closed socket or refused correlationId', async () => {
		__register('mock/ok', live(async () => ({ value: 123 })));
		const platform = mockPlatform();
		platform.send = () => { throw new Error('Invalid access of closed WebSocket'); };
		const ws = { getUserData: () => ({ id: 'u1' }), subscribe() { return true; }, unsubscribe() { return true; }, isSubscribed() { return false; } };

		const errors = [];
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, enc.encode(JSON.stringify({ rpc: 'mock/ok', id: 'm-1', args: [] })).buffer, platform, {
				onError(path, err) { errors.push({ path, err }); }
			});
			await new Promise((r) => setTimeout(r, 40));

			expect(events.filter((e) => e.event === 'rpc.response.unserializable')).toEqual([]);
			expect(errors).toEqual([]);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('emits one production error event with path and reason, never the value or dev location', async () => {
		const serverUrl = pathToFileURL(resolve(import.meta.dirname, '../src/server.js')).href;
		const script = `
			import { createTestServer } from 'svelte-adapter-uws/testing';
			import { live, realtime, createMessage, __register, setOperationalEventSink } from ${JSON.stringify(serverUrl)};

			const events = [];
			const onErrors = [];
			const warns = [];
			const errs = [];
			console.warn = (...a) => warns.push(a.join(' '));
			console.error = (...a) => errs.push(a.join(' '));
			setOperationalEventSink((r) => events.push(r));

			let closeStarted;
			const closeGate = new Promise((r) => { closeStarted = r; });
			let releaseSlow;
			const slowWait = new Promise((r) => { releaseSlow = r; });

			__register('orders/list', live(async () => ({
				secret: 'TOP_SECRET_VALUE_888',
				total: 987654321098765432109n
			})));
			__register('orders/slow', live(async () => {
				closeStarted();
				await slowWait;
				return { ok: true };
			}));

			const hooks = realtime({
				message: createMessage({
					onError(path, err) { onErrors.push({ path, name: err?.name, message: err?.message }); }
				})
			});
			const server = await createTestServer({ handler: hooks });

			// 1. Call returning BigInt
			const ws = new WebSocket(server.wsUrl);
			await new Promise((r) => ws.addEventListener('open', r, { once: true }));
			const replyPromise = new Promise((r) => {
				ws.addEventListener('message', (ev) => {
					const frame = JSON.parse(ev.data);
					if (frame.topic === '__rpc' && frame.event === 'req-prod-1') r(frame.data);
				});
			});
			ws.send(JSON.stringify({ rpc: 'orders/list', id: 'req-prod-1', args: [] }));
			const reply = await replyPromise;
			ws.close();

			// 2. Socket closed mid-call
			const ws2 = new WebSocket(server.wsUrl);
			await new Promise((r) => ws2.addEventListener('open', r, { once: true }));
			ws2.send(JSON.stringify({ rpc: 'orders/slow', id: 'req-prod-2', args: [] }));
			await closeGate;
			ws2.close();
			await new Promise((r) => ws2.addEventListener('close', r, { once: true }));
			await new Promise((r) => setTimeout(r, 40));
			releaseSlow();
			await new Promise((r) => setTimeout(r, 80));

			// Snapshot before server.close() emits shutdown.drain.completed (info).
			const preCloseEvents = events.slice();
			await server.close();
			process.stdout.write(JSON.stringify({ reply, events: preCloseEvents, onErrors, warns, errs }));
		`;

		const { stdout } = await execFileAsync(
			process.execPath,
			['--input-type=module', '-e', script],
			{
				cwd: resolve(import.meta.dirname, '..'),
				env: { ...process.env, NODE_ENV: 'production' },
				timeout: 15_000
			}
		);

		const out = JSON.parse(stdout);
		expect(out.reply).toMatchObject({
			id: 'req-prod-1',
			ok: false,
			code: 'INTERNAL_ERROR',
			error: 'Internal server error',
			requestId: 'req-prod-1'
		});
		expect(out.events).toHaveLength(1);
		expect(out.events[0].event).toBe('rpc.response.unserializable');
		expect(out.events[0].severity).toBe('error');
		expect(out.events[0].attributes.path).toBe('orders/list');
		expect(out.events[0].attributes.requestId).toBe('req-prod-1');
		expect(typeof out.events[0].attributes.reason).toBe('string');
		expect(out.events[0].attributes.reason.toLowerCase()).toContain('bigint');
		expect(out.events[0].attributes.location).toBeUndefined();
		const serializedEvent = JSON.stringify(out.events[0]);
		expect(serializedEvent).not.toContain('TOP_SECRET_VALUE_888');
		expect(serializedEvent).not.toContain('987654321098765432109');

		expect(out.onErrors).toHaveLength(1);
		expect(out.onErrors[0].path).toBe('orders/list');
		// The adapter may warn about the setup of this small server.
		expect([...out.warns, ...out.errs].filter((line) => line.includes('svelte-realtime'))).toEqual([]);
	});

	it('locates first unserializable position accurately across nested shapes and DAGs', () => {
		expect(_findUnserializableLocation({ ok: true, data: 1n })).toBe('data');
		expect(_findUnserializableLocation({ ok: true, data: [{ total: 1 }, { total: 2 }, { total: 3 }, { total: 4n }] })).toBe('[3].total');
		expect(_findUnserializableLocation({ ok: true, data: { 'bad-key': { v: Object(2n) } } })).toBe('["bad-key"].v');

		const shared = { a: 1 };
		expect(_findUnserializableLocation({ ok: true, data: [shared, shared, { deep: 5n }] })).toBe('[2].deep');

		const cycle = [];
		cycle.push(cycle);
		expect(_findUnserializableLocation({ ok: true, data: cycle })).toBe('[0]');

		const throwingGetter = {};
		Object.defineProperty(throwingGetter, 'boom', {
			enumerable: true,
			get() { throw new Error('getter threw'); }
		});
		expect(_findUnserializableLocation({ ok: true, data: { row: throwingGetter } })).toBe('row.boom');

		const selfToJson = { x: 1n, toJSON() { return this; } };
		expect(_findUnserializableLocation({ ok: true, data: selfToJson })).toBe('x');

		const crossRealmBigInt = runInNewContext('Object(1n)');
		expect(_findUnserializableLocation({ ok: true, data: { cross: crossRealmBigInt } })).toBe('cross');

		const fnWithBadToJson = () => {};
		fnWithBadToJson.toJSON = () => { throw new Error('fn toJSON'); };
		expect(_findUnserializableLocation({ ok: true, data: { fn: fnWithBadToJson } })).toBe('fn');

		const throwingLen = new Proxy([], {
			get(t, p) {
				if (p === 'toJSON') return undefined;
				if (p === 'length') throw new Error('length threw');
				return t[p];
			}
		});
		expect(_findUnserializableLocation({ ok: true, data: { arr: throwingLen } })).toBe('arr');

		const { proxy: revokedProxy, revoke } = Proxy.revocable([], {});
		revoke();
		expect(_findUnserializableLocation({ ok: true, data: revokedProxy })).toBe('data');
		expect(_serializationError({ ok: true, toJSON() { return undefined; } })).toBeInstanceOf(TypeError);
	});

	it('recovers cleanly from revoked Proxies, stateful toJSON in batches, and hostile middleware envelopes', async () => {
		__register('edge/revoked', live(async () => {
			const { proxy, revoke } = Proxy.revocable([], {});
			revoke();
			return { proxy };
		}));
		__register('edge/throwing-len', live(() => new Proxy([], {
			get(t, p) {
				if (p === 'then' || p === 'toJSON') return undefined;
				if (p === 'length') throw new Error('bad length');
				return t[p];
			}
		})));
		let onceCalls = 0;
		__register('edge/once-tojson', live(async () => ({
			toJSON() {
				if (onceCalls++ === 0) throw new Error('transient toJSON');
				return { recovered: true };
			}
		})));
		let secondCalls = 0;
		__register('edge/flaky-second', live(async () => ({
			toJSON() {
				if (++secondCalls >= 2) throw new Error('second toJSON threw');
				return { kept: true };
			}
		})));
		__register('edge/bigint', live(async () => ({ n: 3n })));
		__register('edge/ok', live(async () => ({ fine: true })));

		await startServer();

		// 1. Revoked Proxy and throwing-length Array Proxy do not crash dev size check or location walk.
		for (const path of ['edge/revoked', 'edge/throwing-len']) {
			let caught;
			try {
				await __rpc(path).fresh();
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(RpcError);
			expect(caught.code).toBe('INTERNAL_ERROR');
			expect(events.filter((e) => e.event === 'rpc.response.unserializable' && e.attributes?.path === path)).toHaveLength(1);
			expect(onErrors.filter((e) => e.path === path)).toHaveLength(1);
		}

		// 2. Batch with a stateful toJSON that succeeds on its second invocation does not hang.
		{
			let p1;
			let p2;
			const bp = batch(() => [p1 = __rpc('edge/once-tojson').fresh(), p2 = __rpc('edge/ok').fresh()]);
			bp.catch(() => {});
			const settled = await Promise.allSettled([p1, p2]);
			expect(settled[0]).toEqual({ status: 'fulfilled', value: { recovered: true } });
			expect(settled[1]).toEqual({ status: 'fulfilled', value: { fine: true } });
		}

		// 3. Batch with [BigInt, flaky-second-call toJSON]: snapshotting prevents second toJSON call on retry.
		{
			let p1;
			let p2;
			const bp = batch(() => [p1 = __rpc('edge/bigint').fresh(), p2 = __rpc('edge/flaky-second').fresh()]);
			bp.catch(() => {});
			const settled = await Promise.allSettled([p1, p2]);
			expect(settled[0].status).toBe('rejected');
			expect(settled[0].reason.code).toBe('INTERNAL_ERROR');
			expect(settled[1]).toEqual({ status: 'fulfilled', value: { kept: true } });
		}

		// 4. Middleware returning an envelope with a BigInt requestId still sends a clean INTERNAL_ERROR.
		live.middleware(async () => ({ ok: true, data: 1, requestId: 99n }));
		try {
			let caught;
			try {
				await __rpc('edge/ok').fresh();
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(RpcError);
			expect(caught.code).toBe('INTERNAL_ERROR');
			const ev = events.filter((e) => e.event === 'rpc.response.unserializable' && e.attributes?.path === 'edge/ok');
			expect(ev).toHaveLength(1);
			expect(typeof ev[0].attributes.requestId).toBe('string');
		} finally {
			_resetMiddleware();
		}
	});
});
