import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createTestServer, esc } from 'svelte-adapter-uws/testing';
import {
	live,
	LiveError,
	__register,
	__registerAggregate,
	_resetAggregates,
	_activateDerived,
	setBus,
	setCronPlatform,
	onError,
	message,
	close,
	unsubscribe,
	handleRpc,
	publish,
	_isValidWireName
} from '../server.js';

const serverModuleUrl = new URL('../server.js', import.meta.url).href;
const testingModuleUrl = new URL('../node_modules/svelte-adapter-uws/testing.js', import.meta.url).href;
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

/**
 * Connect a real WebSocket client to a `createTestServer` instance.
 * Collects all received parsed JSON frames and exposes helpers for
 * `hello`, `subscribe`, `rpc`, `batchRpc`, `volatileRpc`, and `binaryRpc`.
 */
async function connectClient(serverUrl, { batchCap = false } = {}) {
	const ws = new WebSocket(serverUrl.replace(/^http/, 'ws') + '/ws');
	const frames = [];
	const rawFrames = [];
	const waiters = [];

	ws.addEventListener('message', (ev) => {
		const raw = String(ev.data);
		rawFrames.push(raw);
		let parsed;
		try { parsed = JSON.parse(raw); } catch { return; }
		frames.push(parsed);
		for (let i = waiters.length - 1; i >= 0; i--) {
			const w = waiters[i];
			if (w.pred(parsed)) {
				waiters.splice(i, 1);
				clearTimeout(w.timer);
				w.resolve(parsed);
			}
		}
	});

	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
		ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
		ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err); }, { once: true });
	});

	function waitFor(pred, timeoutMs = 4000) {
		for (const f of frames) {
			if (pred(f)) return Promise.resolve(f);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = waiters.findIndex((w) => w.resolve === resolve);
				if (idx !== -1) waiters.splice(idx, 1);
				reject(new Error('Timed out waiting for WS frame'));
			}, timeoutMs);
			waiters.push({ pred, resolve, timer });
		});
	}

	await waitFor((f) => f.type === 'welcome');

	if (batchCap) {
		ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
		// Give uWS one tick to process the hello frame before subscribing/publishing.
		await new Promise((r) => setTimeout(r, 15));
	}

	let reqSeq = 0;

	async function subscribe(topic) {
		const ref = 'sub-' + (++reqSeq);
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref }));
		return await waitFor((f) => (f.type === 'subscribed' || f.type === 'subscribe-denied') && f.ref === ref);
	}

	async function rpc(path, args = [], extra = {}) {
		const id = 'rpc-' + (++reqSeq);
		ws.send(JSON.stringify({ rpc: path, id, args, ...extra }));
		const frame = await waitFor((f) => f.topic === '__rpc' && f.event === id);
		return frame.data;
	}

	async function batchRpc(calls) {
		ws.send(JSON.stringify({ batch: calls }));
		const frame = await waitFor((f) => f.topic === '__rpc' && f.event === '__batch');
		// Remove consumed batch frame so subsequent batchRpc calls wait for a fresh one.
		const idx = frames.indexOf(frame);
		if (idx !== -1) frames.splice(idx, 1);
		return frame.data;
	}

	function volatileRpc(path, args = []) {
		ws.send(JSON.stringify({ rpc: path, args }));
	}

	async function binaryRpc(path, payloadBytes, args) {
		const id = 'bin-' + (++reqSeq);
		const headerObj = args ? { rpc: path, id, args } : { rpc: path, id };
		const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
		const buf = new Uint8Array(3 + headerBytes.length + payloadBytes.length);
		buf[0] = 0x00;
		buf[1] = (headerBytes.length >> 8) & 0xff;
		buf[2] = headerBytes.length & 0xff;
		buf.set(headerBytes, 3);
		buf.set(payloadBytes, 3 + headerBytes.length);
		ws.send(buf);
		const frame = await waitFor((f) => f.topic === '__rpc' && f.event === id);
		return frame.data;
	}

	function topicEvents(topic) {
		const out = [];
		for (const f of frames) {
			if (f.type === 'batch' && Array.isArray(f.events)) {
				for (const ev of f.events) {
					if (ev.topic === topic) out.push(ev);
				}
			} else if (f.topic === topic) {
				out.push(f);
			}
		}
		return out;
	}

	function clearFrames() {
		frames.length = 0;
		rawFrames.length = 0;
	}

	async function closeClient() {
		if (ws.readyState === WebSocket.CLOSED) return;
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, 1000);
			ws.addEventListener('close', () => { clearTimeout(timer); resolve(); }, { once: true });
			ws.close();
		});
	}

	return { ws, frames, rawFrames, waitFor, subscribe, rpc, batchRpc, volatileRpc, binaryRpc, topicEvents, clearFrames, close: closeClient };
}

async function createRealtimeTestServer() {
	const server = await createTestServer({
		handler: {
			upgrade() { return { id: 'u1' }; },
			message,
			close,
			unsubscribe
		}
	});
	setCronPlatform(server.platform);
	_activateDerived(server.platform);
	return server;
}

describe('wire name rule parity with adapter 0.5.12 esc()', () => {
	it('matches adapter esc() for every single byte 0..255 in strings', () => {
		for (let code = 0; code <= 255; code++) {
			const sample = 'a' + String.fromCharCode(code) + 'b';
			let escAllowed = true;
			try { esc(sample); } catch { escAllowed = false; }
			expect(_isValidWireName(sample), `charCode ${code}`).toBe(escAllowed);
		}
	});

	it('preserves values adapter 0.5.12 allows (U+2028, U+2029, non-ASCII, empty string, lone surrogate, numbers, booleans)', () => {
		const allowed = [
			'',
			'room:42',
			'room:a\u2028b',
			'room:a\u2029b',
			'room:\u00e9\u65e5\u672c',
			'room:a\uD800b',
			'room:a\x7fb',
			0,
			42,
			-1,
			3.14,
			true,
			false
		];
		for (const v of allowed) {
			expect(() => esc(v)).not.toThrow();
			expect(_isValidWireName(v)).toBe(true);
		}
	});

	it('rejects invalid characters and unsafe non-strings', () => {
		const rejected = [
			'room:4"2',
			'room:4\\2',
			'room:4\n2',
			'room:4\r2',
			'room:4\t2',
			'room:4\x002',
			'room:4\x1f2',
			undefined,
			null,
			[],
			['a'],
			{},
			{ length: 1 },
			Object.create(null),
			Symbol('x'),
			() => {},
			(a) => a
		];
		for (const v of rejected) {
			expect(_isValidWireName(v)).toBe(false);
		}
	});

	it('handles cache turnover (>2048 distinct names and >256-char names) without accepting bad names', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		try {
			__register('cache/flood', live((ctx, names) => {
				for (const n of names) ctx.publish(n, 'ev', 1);
				return 'ok';
			}));
			const batch = [];
			for (let i = 0; i < 2100; i++) batch.push('room:c' + i);
			batch.push('room:' + 'x'.repeat(300));
			const res = await client.rpc('cache/flood', [batch]);
			expect(res.ok).toBe(true);

			const bad = await client.rpc('cache/flood', [['room:bad"after-evict']]);
			expect(bad.ok).toBe(false);
			expect(bad.code).toBe('INVALID_TOPIC');
			expect(bad.error).not.toContain('bad"after-evict');
		} finally {
			await client.close();
			await server.close();
		}
	});
});

describe('real createTestServer publish refusal across all surfaces', () => {
	afterEach(() => {
		onError(null);
		_resetAggregates();
	});

	it('refuses invalid topic and event names inside ctx.publish without echoing raw input', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		try {
			__register('pub/plain', live((ctx, id, ev) => {
				ctx.publish(id === '__UNDEF__' ? undefined : 'room:' + id, ev === '__UNDEF__' ? undefined : ev, { ok: 1 });
				return 'sent';
			}));
			__register('pub/raw', live((ctx, topic, ev) => {
				ctx.publish(topic, ev, { ok: 1 });
				return 'sent';
			}));

			for (const badId of ['4"2', '4\\2', '4\n2', '4\x002']) {
				const r = await client.rpc('pub/plain', [badId, 'msg']);
				expect(r.ok).toBe(false);
				expect(r.code).toBe('INVALID_TOPIC');
				expect(r.error).not.toContain(badId);
			}

			for (const badTopic of [null, ['a'], {}]) {
				const r = await client.rpc('pub/raw', [badTopic, 'msg']);
				expect(r.ok).toBe(false);
				expect(r.code).toBe('INVALID_TOPIC');
			}
			const rUndefTopic = await client.rpc('pub/plain', ['__UNDEF__', 'msg']);
			expect(rUndefTopic.ok).toBe(false);
			expect(rUndefTopic.code).toBe('INVALID_TOPIC');

			for (const badEv of ['ev"1', 'ev\\1', 'ev\n1', 'ev\x001']) {
				const r = await client.rpc('pub/plain', ['ok', badEv]);
				expect(r.ok).toBe(false);
				expect(r.code).toBe('INVALID_EVENT');
				expect(r.error).not.toContain(badEv);
			}
			const rUndefEv = await client.rpc('pub/plain', ['ok', '__UNDEF__']);
			expect(rUndefEv.ok).toBe(false);
			expect(rUndefEv.code).toBe('INVALID_EVENT');

			// Preserves U+2028 and numeric event names that adapter 0.5.12 allows.
			const u2028 = await client.rpc('pub/plain', ['ok\u2028x', 'ev\u2028y']);
			expect(u2028).toEqual({ id: u2028.id, ok: true, data: 'sent' });
			const numEv = await client.rpc('pub/raw', ['room:num-ev', 42]);
			expect(numEv.ok).toBe(true);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('delivers INVALID_TOPIC / INVALID_EVENT synchronously to handler try/catch', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		try {
			__register('pub/caught', live((ctx, topic, event) => {
				try {
					ctx.publish(topic, event, { x: 1 });
					return { caught: false };
				} catch (err) {
					return {
						caught: true,
						isLiveError: err instanceof LiveError,
						code: err instanceof LiveError ? err.code : null,
						leaksInput: typeof err?.message === 'string' && (err.message.includes('secret"val') || err.message.includes('ev"secret'))
					};
				}
			}));

			const r1 = await client.rpc('pub/caught', ['room:secret"val', 'msg']);
			expect(r1.ok).toBe(true);
			expect(r1.data).toEqual({ caught: true, isLiveError: true, code: 'INVALID_TOPIC', leaksInput: false });

			const r2 = await client.rpc('pub/caught', ['room:ok', 'ev"secret']);
			expect(r2.ok).toBe(true);
			expect(r2.data).toEqual({ caught: true, isLiveError: true, code: 'INVALID_EVENT', leaksInput: false });
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('refuses invalid topic in live.validated, batch RPC frame, volatile RPC frame, and live.room action', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		try {
			const stringSchema = {
				safeParse(v) {
					return typeof v === 'string'
						? { success: true, data: v }
						: { success: false, error: { issues: [{ message: 'must be string' }] } };
				}
			};
			__register('pub/validated', live.validated(stringSchema, (ctx, id) => {
				ctx.publish('room:' + id, 'msg', { id });
				return 'ok';
			}));
			__register('pub/healthy', live(() => 'still-alive'));

			const room = live.room({
				topic: (_ctx, roomId) => 'chatroom:' + roomId,
				topicArgs: 1,
				init: () => [],
				actions: {
					send: (ctx, _roomId, text) => {
						ctx.publish('message', { text });
						return 'delivered';
					},
					sendCaught: (ctx, _roomId, text) => {
						try {
							ctx.publish('message', { text });
							return { caught: false };
						} catch (err) {
							return { caught: true, code: err instanceof LiveError ? err.code : null };
						}
					}
				}
			});
			__register('rooms/chat/__data', room.__dataStream);
			__register('rooms/chat/__action/send', room.__actions.send);
			__register('rooms/chat/__action/sendCaught', room.__actions.sendCaught);

			// live.validated
			const rVal = await client.rpc('pub/validated', ['4"2']);
			expect(rVal.ok).toBe(false);
			expect(rVal.code).toBe('INVALID_TOPIC');

			// batch RPC frame
			const rBatch = await client.batchRpc([
				{ rpc: 'pub/validated', id: 'b1', args: ['4"2'] },
				{ rpc: 'pub/healthy', id: 'b2', args: [] }
			]);
			expect(rBatch.batch[0].ok).toBe(false);
			expect(rBatch.batch[0].code).toBe('INVALID_TOPIC');
			expect(rBatch.batch[1]).toEqual({ id: 'b2', ok: true, data: 'still-alive' });

			// volatile (no-id) RPC frame
			client.volatileRpc('pub/validated', ['4"2']);
			await new Promise((r) => setTimeout(r, 30));
			const afterVol = await client.rpc('pub/healthy', []);
			expect(afterVol.ok).toBe(true);
			expect(afterVol.data).toBe('still-alive');

			// live.room action
			const rRoom = await client.rpc('rooms/chat/__action/send', ['4"2', 'hi']);
			expect(rRoom.ok).toBe(false);
			expect(rRoom.code).toBe('INVALID_TOPIC');

			const rRoomCaught = await client.rpc('rooms/chat/__action/sendCaught', ['4"2', 'hi']);
			expect(rRoomCaught.ok).toBe(true);
			expect(rRoomCaught.data).toEqual({ caught: true, code: 'INVALID_TOPIC' });

			// Valid room subscribe vs invalid room subscribe
			const rRoomSubBad = await client.rpc('rooms/chat/__data', ['4"2'], { stream: true });
			expect(rRoomSubBad.ok).toBe(false);
			expect(rRoomSubBad.code).toBe('INVALID_TOPIC');

			const rRoomSubOk = await client.rpc('rooms/chat/__data', ['lobby'], { stream: true });
			expect(rRoomSubOk.ok).toBe(true);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('refuses invalid names upfront in publishDebounced/debounce, publishThrottled/throttle, ctx.batch, ctx.signal, top-level publish(), and stream subscribe', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		try {
			await client.subscribe('batch:first');
			client.clearFrames();

			__register('helpers/debounced', live((ctx, t, e) => { ctx.publishDebounced(t, e, { v: 1 }, 20); return 'ok'; }));
			__register('helpers/debounce', live((ctx, t, e) => { ctx.debounce(t, e, { v: 1 }, 20); return 'ok'; }));
			__register('helpers/throttled', live((ctx, t, e) => { ctx.publishThrottled(t, e, { v: 1 }, 20); return 'ok'; }));
			__register('helpers/throttle', live((ctx, t, e) => { ctx.throttle(t, e, { v: 1 }, 20); return 'ok'; }));
			__register('helpers/batch', live((ctx, badTopic, badEvent) => {
				ctx.batch([
					{ topic: 'batch:first', event: 'ev', data: { n: 1 } },
					{ topic: badTopic, event: badEvent, data: { n: 2 } }
				]);
				return 'ok';
			}));
			__register('helpers/signal', live((ctx, userId, event) => {
				ctx.signal(userId, event, { v: 1 });
				return 'ok';
			}));
			__register('helpers/stream', live.stream((_ctx, id) => 'stream:' + id, () => []));

			for (const path of ['helpers/debounced', 'helpers/debounce', 'helpers/throttled', 'helpers/throttle']) {
				const rt = await client.rpc(path, ['bad"t', 'ev']);
				expect(rt.ok).toBe(false);
				expect(rt.code).toBe('INVALID_TOPIC');

				const re = await client.rpc(path, ['good:t', 'bad"e']);
				expect(re.ok).toBe(false);
				expect(re.code).toBe('INVALID_EVENT');
			}

			// ctx.batch validates all entries upfront before publishing entry 0
			const rbTopic = await client.rpc('helpers/batch', ['bad"t', 'ev']);
			expect(rbTopic.ok).toBe(false);
			expect(rbTopic.code).toBe('INVALID_TOPIC');
			const rbEvent = await client.rpc('helpers/batch', ['batch:second', 'bad"e']);
			expect(rbEvent.ok).toBe(false);
			expect(rbEvent.code).toBe('INVALID_EVENT');
			await new Promise((r) => setTimeout(r, 25));
			expect(client.topicEvents('batch:first')).toHaveLength(0);

			// ctx.signal validates userId and event
			const rsUser = await client.rpc('helpers/signal', ['bad"user', 'ev']);
			expect(rsUser.ok).toBe(false);
			expect(rsUser.code).toBe('INVALID_USER_ID');
			const rsEv = await client.rpc('helpers/signal', ['u1', 'bad"ev']);
			expect(rsEv.ok).toBe(false);
			expect(rsEv.code).toBe('INVALID_EVENT');

			// stream subscribe refuses invalid resolved topic
			const rStream = await client.rpc('helpers/stream', ['4"2'], { stream: true });
			expect(rStream.ok).toBe(false);
			expect(rStream.code).toBe('INVALID_TOPIC');

			// top-level publish() refuses invalid topic and event synchronously
			expect(() => publish('bad"topic', 'ev', { a: 1 })).toThrow(LiveError);
			try { publish('bad"topic', 'ev', { a: 1 }); } catch (err) {
				expect(err).toBeInstanceOf(LiveError);
				expect(err.code).toBe('INVALID_TOPIC');
			}
			try { publish('good:topic', 'bad"ev', { a: 1 }); } catch (err) {
				expect(err).toBeInstanceOf(LiveError);
				expect(err.code).toBe('INVALID_EVENT');
			}
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('contains bad-data throws in debounce and throttle trailing timers and does not stick the throttle key', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		try {
			await client.subscribe('throt:k');
			await client.subscribe('deb:k');
			client.clearFrames();

			__register('timer/throttle', live((ctx, kind) => {
				const payload = kind === 'bigint' ? { n: 1n } : { n: kind };
				ctx.publishThrottled('throt:k', 'tick', payload, 25);
				return 'ok';
			}));
			__register('timer/debounce', live((ctx, kind) => {
				const payload = kind === 'bigint' ? { n: 1n } : { n: kind };
				ctx.publishDebounced('deb:k', 'tick', payload, 25);
				return 'ok';
			}));

			// Leading valid + trailing BigInt
			expect((await client.rpc('timer/throttle', ['lead'])).ok).toBe(true);
			expect((await client.rpc('timer/throttle', ['bigint'])).ok).toBe(true);

			// Wait for trailing edge timer to fire and fail cleanly
			await new Promise((r) => setTimeout(r, 60));
			expect(errors.some((e) => e.path === 'publishThrottled')).toBe(true);

			// Key must NOT be stuck: a later throttled call on the same key must deliver immediately!
			expect((await client.rpc('timer/throttle', ['recovered'])).ok).toBe(true);
			await client.waitFor((f) => f.topic === 'throt:k' && f.data?.n === 'recovered');
			const throtEvs = client.topicEvents('throt:k').map((e) => e.data?.n);
			expect(throtEvs).toEqual(['lead', 'recovered']);

			// Debounce with BigInt data: contained & reported, subsequent valid debounce delivers
			expect((await client.rpc('timer/debounce', ['bigint'])).ok).toBe(true);
			await new Promise((r) => setTimeout(r, 60));
			expect(errors.some((e) => e.path === 'publishDebounced')).toBe(true);

			expect((await client.rpc('timer/debounce', ['after-bad'])).ok).toBe(true);
			await client.waitFor((f) => f.topic === 'deb:k' && f.data?.n === 'after-bad');
		} finally {
			await client.close();
			await server.close();
		}
	});
});

describe('batch flush failure isolation on both batched and per-event fallback paths', () => {
	afterEach(() => {
		onError(null);
		setBus(null);
		_resetAggregates();
	});

	it.each([
		['shared frame', true, true, null],
		['legacy subscriber', false, true, null],
		['disjoint subscribers', true, false, null],
		['partial delivery before a serialization failure', false, false, 'data'],
		['partial delivery with singleton forwarding', false, false, 'split'],
		['relay failure after a shared frame', true, true, 'relay'],
		['a publish-only bus', false, true, null, true],
		['a publish-only relay failure', true, true, 'single', true]
	])('runs watchers and relays once per event with %s', async (_, batchCap, shared, fail, singleOnly) => {
		const server = await createRealtimeTestServer();
		const a = await connectClient(server.url, { batchCap });
		const b = await connectClient(server.url, { batchCap });
		const relayed = [];
		const errors = [];
		onError((path) => errors.push(path));
		try {
			setBus({ wrap(local) {
				return {
					publish(topic, event, data, options) {
						const result = local.publish(topic, event, data, options);
						relayed.push([topic, data]);
						if (fail === 'single' && topic === 'counts:a') throw new Error('relay offline');
						return result;
					},
					publishBatched: singleOnly ? local.publishBatched : function (messages) {
						if (fail === 'split' && messages.length === 1) {
							const { topic, event, data, options } = messages[0];
							local.publish(topic, event, data, options);
						} else {
							local.publishBatched(messages.slice());
						}
						for (const { topic, data } of messages) relayed.push([topic, data]);
						if (fail === 'relay') throw new Error('relay failed after delivery');
					}
				};
			} });
			const agg = live.aggregate('counts:a', {
				count: { init: () => 0, reduce: n => n + 1 }
			}, { topic: 'counts:total' });
			__registerAggregate('counts/total', agg);
			await a.subscribe('counts:a');
			await b.subscribe('counts:b');
			if (shared) {
				await a.subscribe('counts:b');
				await b.subscribe('counts:a');
			}
			await a.subscribe('counts:total');
			a.clearFrames();
			b.clearFrames();
			__register('counts/send', live(ctx => {
				ctx.publish('counts:a', 'add', 1);
				if (fail === 'data' || fail === 'split') ctx.publish('counts:b', 'bad', 1n);
				ctx.publish('counts:b', 'add', 2);
				return true;
			}));
			expect((await a.rpc('counts/send')).ok).toBe(true);
			await a.waitFor(f => f.topic === 'counts:total');
			await b.waitFor(f => f.topic === 'counts:b' || f.events?.some(e => e.topic === 'counts:b'));
			expect(a.topicEvents('counts:a').map(e => e.data)).toEqual([1]);
			expect(b.topicEvents('counts:b').map(e => e.data)).toEqual([2]);
			expect(a.topicEvents('counts:total').map(e => e.data.count)).toEqual([1]);
			expect(relayed.sort()).toEqual([['counts:a', 1], ['counts:b', 2], ['counts:total', { count: 1 }]]);
			expect(errors).toEqual(fail ? ['publish'] : []);
		} finally {
			await Promise.all([a.close(), b.close()]);
			await server.close();
		}
	});

	it.each([
		['shared frame', true, true, false, [1, 2, 3]],
		['legacy subscriber', false, true, false, [1, 2, 3]],
		['disjoint subscribers', true, false, false, [1, 2, 3]],
		['a publish-only bus', true, true, true, [2, 3]]
	])('keeps one relay and one watcher run per entry of a coalesced batch with %s', async (_, batchCap, shared, singleOnly, once) => {
		const server = await createRealtimeTestServer();
		const a = await connectClient(server.url, { batchCap });
		const b = await connectClient(server.url, { batchCap });
		const relayed = [];
		try {
			setBus({ wrap(local) {
				const bus = {
					publish(topic, event, data, options) {
						const result = local.publish(topic, event, data, options);
						if (topic !== 'keyed:total') relayed.push(data);
						return result;
					}
				};
				if (!singleOnly) bus.publishBatched = (messages) => {
					local.publishBatched(messages);
					for (const { data } of messages) relayed.push(data);
				};
				return bus;
			} });
			const agg = live.aggregate('keyed:a', {
				seen: { init: () => [], reduce: (seen, event, data) => [...seen, data] }
			}, { topic: 'keyed:total' });
			__registerAggregate('keyed/total', agg);
			await a.subscribe('keyed:a');
			await b.subscribe('keyed:b');
			if (shared) {
				await a.subscribe('keyed:b');
				await b.subscribe('keyed:a');
			}
			await a.subscribe('keyed:total');
			a.clearFrames();
			b.clearFrames();
			__register('keyed/send', live(ctx => {
				ctx.platform.publishBatched([
					{ topic: 'keyed:a', event: 'move', data: 1, coalesceKey: 'cursor:u1' },
					{ topic: 'keyed:b', event: 'add', data: 2 },
					{ topic: 'keyed:a', event: 'move', data: 3, coalesceKey: 'cursor:u1' }
				]);
				return true;
			}));
			expect((await a.rpc('keyed/send')).ok).toBe(true);
			await b.waitFor(f => f.topic === 'keyed:b' || f.events?.some(e => e.topic === 'keyed:b'));
			expect(a.topicEvents('keyed:a').map(e => e.data)).toEqual([3]);
			expect(b.topicEvents('keyed:b').map(e => e.data)).toEqual([2]);
			expect(a.topicEvents('keyed:total').at(-1).data.seen).toEqual(once.filter(n => n !== 2));
			expect(relayed).toEqual(once);
		} finally {
			await Promise.all([a.close(), b.close()]);
			await server.close();
		}
	});

	it.each([['shared frame', true], ['legacy subscriber', false]])('relays a publish made during or after a batch with %s on its own', async (_, batchCap) => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap });
		const relayed = [];
		try {
			setBus({ wrap: (local) => ({
				publish(topic, event, data, options) {
					const result = local.publish(topic, event, data, options);
					relayed.push([topic, event]);
					return result;
				},
				publishBatched(messages) {
					local.publishBatched(messages);
					for (const { topic, event } of messages) relayed.push([topic, event]);
				}
			}) });
			await client.subscribe('nested:a');
			client.clearFrames();
			__register('nested/send', live(async ctx => {
				ctx.publish('nested:a', 'first', 1);
				ctx.publish('nested:a', 'outer', { toJSON() { ctx.platform.publish('nested:a', 'inner', 2); return 3; } });
				await Promise.resolve();
				await Promise.resolve();
				ctx.platform.publish('nested:a', 'first', 1);
				return true;
			}));
			expect((await client.rpc('nested/send')).ok).toBe(true);
			expect(client.topicEvents('nested:a').map(e => e.event).sort()).toEqual(['first', 'first', 'inner', 'outer']);
			expect(relayed.map(([, event]) => event).sort()).toEqual(['first', 'first', 'inner', 'outer']);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('delivers sibling valid events exactly once on the batched fast path (and keeps functions/symbols working)', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		try {
			await client.subscribe('fast:room');
			client.clearFrames();

			__register('batch/fast-mixed', live((ctx) => {
				const circular = {};
				circular.self = circular;
				ctx.publish('fast:room', 'e1', { v: 1 });
				ctx.publish('fast:room', 'e-bad-bigint', { bad: 1n });
				ctx.publish('fast:room', 'e2', { v: 2 });
				ctx.publish('fast:room', 'e-bad-circ', circular);
				ctx.publish('fast:room', 'e3', { v: 3 });
				return 'queued';
			}));

			const res = await client.rpc('batch/fast-mixed', []);
			expect(res.ok).toBe(true);

			await client.waitFor((f) => {
				if (f.type === 'batch') return f.events.some((e) => e.event === 'e3');
				return f.event === 'e3';
			});
			await new Promise((r) => setTimeout(r, 25));

			const delivered = client.topicEvents('fast:room');
			expect(delivered.map((e) => e.event)).toEqual(['e1', 'e2', 'e3']);
			expect(delivered.map((e) => e.data)).toEqual([{ v: 1 }, { v: 2 }, { v: 3 }]);
			expect(errors.filter((e) => e.path === 'publish')).toHaveLength(2);

			// Adapter 0.5.12 allows function and symbol data without throwing.
			errors.length = 0;
			client.clearFrames();
			__register('batch/fn-sym', live((ctx) => {
				ctx.publish('fast:room', 'e-fn', () => {});
				ctx.publish('fast:room', 'e-sym', Symbol('s'));
				return 'ok';
			}));
			expect((await client.rpc('batch/fn-sym', [])).ok).toBe(true);
			await new Promise((r) => setTimeout(r, 40));
			expect(errors).toHaveLength(0);
			expect(client.rawFrames.some((r) => r.includes('"event":"e-fn"') && r.includes('"event":"e-sym"'))).toBe(true);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('falls back to console.error when no onError handler is registered and cleans coalesceBy entries on bad data', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		const errLogs = [];
		const origErr = console.error;
		console.error = (...args) => { errLogs.push(args); };
		try {
			onError(null);
			__register('fallback/no-onerror', live((ctx) => {
				ctx.publish('noop:room', 'e', { n: 1n });
				return 'ok';
			}));
			expect((await client.rpc('fallback/no-onerror', [])).ok).toBe(true);
			await new Promise((r) => setTimeout(r, 40));
			expect(errLogs.some((a) => String(a[0]).includes('[svelte-realtime] publish error:'))).toBe(true);

			// coalesceBy stream: bad data throws synchronously and cleans up the per-socket map
			// so subsequent valid publishes to that same socket succeed.
			const WS_COALESCED = Symbol.for('adapter-uws.ws.coalesced');
			let lastCoalescedMap = null;
			server.platform.sendCoalesced = (ws, { key, topic, event, data }) => {
				const ud = ws.getUserData();
				let pending = ud[WS_COALESCED];
				if (!pending) { pending = new Map(); ud[WS_COALESCED] = pending; }
				lastCoalescedMap = pending;
				pending.set(key, { topic, event, data });
				for (const [k, item] of pending) {
					server.platform.send(ws, item.topic, item.event, item.data);
					pending.delete(k);
				}
				return true;
			};
			__register('coal/stream', live.stream('coal:room', () => [], {
				coalesceBy: (d) => d.k
			}));
			__register('coal/pub', live((ctx, bad) => {
				ctx.publish('coal:room', 'upd', bad ? { k: 'a', v: 1n } : { k: 'b', v: 42 });
				return 'ok';
			}));
			const subRes = await client.rpc('coal/stream', [], { stream: true });
			expect(subRes.ok).toBe(true);
			client.clearFrames();

			const badRes = await client.rpc('coal/pub', [true]);
			expect(badRes.ok).toBe(false);
			expect(badRes.code).toBe('INTERNAL_ERROR');
			expect(lastCoalescedMap.size).toBe(0);

			// Use a distinct coalesce key 'b' so a leaked poisoned 'a' entry would
			// still be re-sent by sendCoalesced and break this follow-up publish.
			const okRes = await client.rpc('coal/pub', [false]);
			expect(okRes.ok).toBe(true);
			const ev = await client.waitFor((f) => f.topic === 'coal:room' && f.event === 'upd');
			expect(ev.data).toEqual({ k: 'b', v: 42 });

			// Direct ctx.platform.publish with an invalid topic returns INTERNAL_ERROR
			// synchronously without crashing the server.
			__register('direct/platform-publish', live((ctx) => {
				ctx.platform.publish('bad\ntopic', 'upd', { ok: true });
				return 'ok';
			}));
			const directRes = await client.rpc('direct/platform-publish', []);
			expect(directRes.ok).toBe(false);
			expect(directRes.code).toBe('INTERNAL_ERROR');
		} finally {
			console.error = origErr;
			await client.close();
			await server.close();
		}
	});

	it('delivers sibling valid events exactly once without duplicates on the per-event fallback path (disjoint subscribers)', async () => {
		const server = await createRealtimeTestServer();
		// Disjoint subscribers (subA on slow:a, subB on slow:b) force adapter 0.5.12
		// publishBatched onto its per-event platform.publish() fallback loop!
		const subA = await connectClient(server.url, { batchCap: true });
		const subB = await connectClient(server.url, { batchCap: true });
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		try {
			await subA.subscribe('slow:a');
			await subB.subscribe('slow:b');
			subA.clearFrames();
			subB.clearFrames();

			// Case 1: bad entry in the MIDDLE (first event already delivered before throw)
			__register('batch/slow-mid', live((ctx) => {
				ctx.publish('slow:a', 'a1', { v: 1 });
				ctx.publish('slow:b', 'bad', { bad: 1n });
				ctx.publish('slow:b', 'b1', { v: 2 });
				ctx.publish('slow:a', 'a2', { v: 3 });
				return 'ok';
			}));
			expect((await subA.rpc('batch/slow-mid', [])).ok).toBe(true);
			await subA.waitFor((f) => f.topic === 'slow:a' && f.event === 'a2');
			await subB.waitFor((f) => f.topic === 'slow:b' && f.event === 'b1');
			await new Promise((r) => setTimeout(r, 25));

			expect(subA.topicEvents('slow:a').map((e) => e.event)).toEqual(['a1', 'a2']);
			expect(subB.topicEvents('slow:b').map((e) => e.event)).toEqual(['b1']);
			expect(errors.filter((e) => e.path === 'publish')).toHaveLength(1);

			// Case 2: bad entry FIRST
			subA.clearFrames();
			subB.clearFrames();
			errors.length = 0;
			__register('batch/slow-first', live((ctx) => {
				ctx.publish('slow:a', 'bad0', { bad: 2n });
				ctx.publish('slow:a', 'a3', { v: 4 });
				ctx.publish('slow:b', 'b2', { v: 5 });
				return 'ok';
			}));
			expect((await subA.rpc('batch/slow-first', [])).ok).toBe(true);
			await subA.waitFor((f) => f.topic === 'slow:a' && f.event === 'a3');
			await subB.waitFor((f) => f.topic === 'slow:b' && f.event === 'b2');
			await new Promise((r) => setTimeout(r, 25));
			expect(subA.topicEvents('slow:a').map((e) => e.event)).toEqual(['a3']);
			expect(subB.topicEvents('slow:b').map((e) => e.event)).toEqual(['b2']);
			expect(errors.filter((e) => e.path === 'publish')).toHaveLength(1);

			// Case 3: bad entry LAST
			subA.clearFrames();
			subB.clearFrames();
			errors.length = 0;
			__register('batch/slow-last', live((ctx) => {
				ctx.publish('slow:a', 'a4', { v: 6 });
				ctx.publish('slow:b', 'b3', { v: 7 });
				ctx.publish('slow:b', 'bad-last', { bad: 3n });
				return 'ok';
			}));
			expect((await subA.rpc('batch/slow-last', [])).ok).toBe(true);
			await subA.waitFor((f) => f.topic === 'slow:a' && f.event === 'a4');
			await subB.waitFor((f) => f.topic === 'slow:b' && f.event === 'b3');
			await new Promise((r) => setTimeout(r, 25));
			expect(subA.topicEvents('slow:a').map((e) => e.event)).toEqual(['a4']);
			expect(subB.topicEvents('slow:b').map((e) => e.event)).toEqual(['b3']);
			expect(errors.filter((e) => e.path === 'publish')).toHaveLength(1);

			// Case 4: multiple bad entries on fallback path
			subA.clearFrames();
			subB.clearFrames();
			errors.length = 0;
			__register('batch/slow-multi', live((ctx) => {
				const circ = {};
				circ.self = circ;
				ctx.publish('slow:a', 'm1', { v: 1 });
				ctx.publish('slow:a', 'bad1', { bad: 1n });
				ctx.publish('slow:b', 'm2', { v: 2 });
				ctx.publish('slow:b', 'bad2', circ);
				ctx.publish('slow:a', 'm3', { v: 3 });
				return 'ok';
			}));
			expect((await subA.rpc('batch/slow-multi', [])).ok).toBe(true);
			await subA.waitFor((f) => f.topic === 'slow:a' && f.event === 'm3');
			await subB.waitFor((f) => f.topic === 'slow:b' && f.event === 'm2');
			await new Promise((r) => setTimeout(r, 25));
			expect(subA.topicEvents('slow:a').map((e) => e.event)).toEqual(['m1', 'm3']);
			expect(subB.topicEvents('slow:b').map((e) => e.event)).toEqual(['m2']);
			expect(errors.filter((e) => e.path === 'publish')).toHaveLength(2);
		} finally {
			await subA.close();
			await subB.close();
			await server.close();
		}
	});

	it('does not miscount delivered events when an aggregate watcher publishes synchronously during fallback flush', async () => {
		const server = await createRealtimeTestServer();
		const subA = await connectClient(server.url, { batchCap: false });
		const subB = await connectClient(server.url, { batchCap: false });
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		try {
			const agg = live.aggregate('wfallback:a', {
				count: { init: () => 0, reduce: (acc) => acc + 1 }
			}, { topic: 'wfallback:agg-out' });
			__register('agg/wfallback', agg);
			__registerAggregate('agg/wfallback', agg);

			await subA.subscribe('wfallback:a');
			await subB.subscribe('wfallback:b');
			subA.clearFrames();
			subB.clearFrames();

			// If the aggregate's synchronous platform.publish incremented _flushDelivered,
			// the recovery would think index 1 was already delivered and skip index 1/2!
			__register('batch/watcher-fallback', live((ctx) => {
				ctx.publish('wfallback:a', 'first', { v: 1 });
				ctx.publish('wfallback:b', 'bad', { bad: 1n });
				ctx.publish('wfallback:b', 'after', { v: 2 });
				return 'ok';
			}));

			expect((await subA.rpc('batch/watcher-fallback', [])).ok).toBe(true);
			await subA.waitFor((f) => f.topic === 'wfallback:a' && f.event === 'first');
			await subB.waitFor((f) => f.topic === 'wfallback:b' && f.event === 'after');
			await new Promise((r) => setTimeout(r, 25));

			expect(subA.topicEvents('wfallback:a').map((e) => e.event)).toEqual(['first']);
			expect(subB.topicEvents('wfallback:b').map((e) => e.event)).toEqual(['after']);
			expect(errors.filter((e) => e.path === 'publish')).toHaveLength(1);
		} finally {
			await subA.close();
			await subB.close();
			await server.close();
		}
	});
});

describe('reactive watcher, aggregate timer, and RPC executor containment', () => {
	afterEach(() => {
		onError(null);
		_resetAggregates();
	});

	it('contains throwing aggregate reducers without leaking publish depth and contains aggregate debounce timers', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		try {
			const brokenAgg = live.aggregate('agg:src', {
				val: {
					init: () => 0,
					reduce: (_acc, _ev, data) => {
						if (data?.boom) throw new Error('reducer exploded');
						return data?.bigint ? 1n : (data?.v ?? 0);
					}
				}
			}, { topic: 'agg:broken-out', debounce: 15 });
			__register('agg/broken', brokenAgg);
			__registerAggregate('agg/broken', brokenAgg);

			const healthyAgg = live.aggregate('agg:src', {
				seen: { init: () => 0, reduce: (acc) => acc + 1 }
			}, { topic: 'agg:healthy-out' });
			__register('agg/healthy', healthyAgg);
			__registerAggregate('agg/healthy', healthyAgg);

			await client.subscribe('agg:healthy-out');
			client.clearFrames();

			__register('agg/fire', live((ctx, payload) => {
				ctx.publish('agg:src', 'tick', payload);
				return 'ok';
			}));

			// Throw 12 times (> _publishDepth limit 8) to prove _publishDepth is restored in finally
			for (let i = 0; i < 12; i++) {
				expect((await client.rpc('agg/fire', [{ boom: true }])).ok).toBe(true);
			}
			// Now trigger the debounced aggregate timer with BigInt output
			expect((await client.rpc('agg/fire', [{ bigint: true }])).ok).toBe(true);
			await new Promise((r) => setTimeout(r, 50));

			expect(errors.filter((e) => e.path === 'aggregate').length).toBeGreaterThanOrEqual(13);
			// Healthy sibling aggregate still received all 13 events!
			const healthyEvents = client.topicEvents('agg:healthy-out');
			expect(healthyEvents.length).toBeGreaterThanOrEqual(13);
			expect(healthyEvents[healthyEvents.length - 1].data.seen).toBeGreaterThanOrEqual(13);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('contains throwing windowed aggregate reducers and window boundary publish timers', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		try {
			const winAgg = live.aggregate('wagg:src', {
				v: {
					init: () => 1n,
					reduce: (_acc, _ev, data) => {
						if (data?.boom) throw new Error('window reducer failed');
						return 2n;
					}
				}
			}, {
				topic: 'wagg:out',
				windows: {
					short: { type: 'tumbling', durationMs: 30, debounce: 15 }
				}
			});
			__register('agg/windowed', winAgg);
			__registerAggregate('agg/windowed', winAgg);
			__register('wagg/fire', live((ctx, payload) => {
				ctx.publish('wagg:src', 'tick', payload);
				return 'ok';
			}));

			expect((await client.rpc('wagg/fire', [{ boom: true }])).ok).toBe(true);
			expect((await client.rpc('wagg/fire', [{ boom: false }])).ok).toBe(true);
			// Wait for both debounce timer (15ms) and tumbling boundary timer (30ms) to fire
			await new Promise((r) => setTimeout(r, 80));
			expect(errors.filter((e) => e.path === 'aggregate').length).toBeGreaterThanOrEqual(3);
		} finally {
			_resetAggregates();
			await client.close();
			await server.close();
		}
	});

	it('contains lazy-import rejections across normal, batch, volatile, and binary RPC executors', async () => {
		const server = await createRealtimeTestServer();
		const client = await connectClient(server.url, { batchCap: true });
		const rejections = [];
		const onRej = (err) => rejections.push(err);
		process.on('unhandledRejection', onRej);
		try {
			const failingLazy = Object.assign(
				() => Promise.reject(new Error('lazy import failed')),
				{ __lazy: true }
			);
			__register('lazy/broken', failingLazy);

			// Normal RPC
			const r1 = await client.rpc('lazy/broken', []);
			expect(r1.ok).toBe(false);
			expect(r1.code).toBe('INTERNAL_ERROR');

			// Batch RPC
			const r2 = await client.batchRpc([{ rpc: 'lazy/broken', id: 'lb1', args: [] }]);
			expect(r2.batch[0].ok).toBe(false);
			expect(r2.batch[0].code).toBe('INTERNAL_ERROR');

			// Volatile RPC
			client.volatileRpc('lazy/broken', []);
			await new Promise((r) => setTimeout(r, 30));

			// Binary RPC
			const r3 = await client.binaryRpc('lazy/broken', new Uint8Array([1, 2, 3]));
			expect(r3.ok).toBe(false);
			expect(r3.code).toBe('INTERNAL_ERROR');

			// Throwing ws.getUserData() in direct handleRpc call
			const badWs = { getUserData() { throw new Error('closed socket'); } };
			const sent = [];
			const mockPlat = {
				publish() { return true; },
				send(_ws, _t, _e, payload) { sent.push(payload); return 1; }
			};
			__register('lazy/ok', live(() => 'ok'));
			const buf = new TextEncoder().encode(JSON.stringify({ rpc: 'lazy/ok', id: 'u1', args: [] })).buffer;
			handleRpc(badWs, buf, mockPlat);
			await new Promise((r) => setTimeout(r, 30));
			expect(sent[0]?.code).toBe('INTERNAL_ERROR');

			expect(rejections).toHaveLength(0);
		} finally {
			process.off('unhandledRejection', onRej);
			await client.close();
			await server.close();
		}
	});
});

describe('child-process survival in production mode', () => {
	it('names a live module that does not load once, and answers its callers', () => {
		const script = `
import { __register, handleRpc } from ${JSON.stringify(serverModuleUrl)};
const encode = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;
const ws = { getUserData: () => ({}) };
const answers = [];
const platform = { publish() {}, send(ws, topic, id, data) { answers.push(data.code); if (answers.length === 3) console.log(answers.join()); } };
const broken = Object.assign(async () => { throw new Error('DATABASE_URL is missing'); }, { __lazy: true });
__register('orders/list', broken);
__register('orders/add', broken);
for (const rpc of ['orders/list', 'orders/list', 'orders/add']) handleRpc(ws, encode({ rpc, id: '1', args: [] }), platform);
`;
		const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
			cwd: repoRoot, env: { ...process.env, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 20000
		});
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trim()).toBe('INTERNAL_ERROR,INTERNAL_ERROR,INTERNAL_ERROR');
		expect(run.stderr.match(/orders\/list error: Error: DATABASE_URL is missing/g)).toHaveLength(1);
		expect(run.stderr.match(/orders\/add error: Error: DATABASE_URL is missing/g)).toHaveLength(1);
	});

	it('survives every invalid name, bad data, timer, watcher, and lazy-import case with zero uncaught exceptions', async () => {
		const script = `
import { createTestServer } from ${JSON.stringify(testingModuleUrl)};
import {
	live,
	LiveError,
	__register,
	__registerAggregate,
	_activateDerived,
	setCronPlatform,
	onError,
	message,
	close,
	unsubscribe,
	publish
} from ${JSON.stringify(serverModuleUrl)};

let uncaught = 0;
let unhandled = 0;
process.on('uncaughtException', (err) => { uncaught++; console.error('UNCAUGHT', err); });
process.on('unhandledRejection', (err) => { unhandled++; console.error('UNHANDLED', err); });

const reported = [];
onError((path, err) => reported.push(path + ':' + (err?.name || 'Error')));

const server = await createTestServer({
	handler: {
		upgrade() { return { id: 'child-u1' }; },
		message,
		close,
		unsubscribe
	}
});
let ws;
try {
setCronPlatform(server.platform);
_activateDerived(server.platform);

const stringSchema = { safeParse(v) { return typeof v === 'string' ? { success: true, data: v } : { success: false, error: { issues: [{ message: 'bad' }] } }; } };
__register('s/plain', live((ctx, t, e) => { ctx.publish(t, e, { ok: 1 }); return 'sent'; }));
__register('s/undef', live((ctx) => { ctx.publish(undefined, 'ev', 1); return 'sent'; }));
__register('s/caught', live((ctx, t) => {
	try { ctx.publish(t, 'ev', 1); return 'no-throw'; }
	catch (err) { return err instanceof LiveError ? err.code : 'OTHER'; }
}));
__register('s/validated', live.validated(stringSchema, (ctx, id) => { ctx.publish('room:' + id, 'ev', 1); return 'sent'; }));
__register('s/bigint', live((ctx) => { ctx.publish('room:good', 'ev', { n: 1n }); return 'sent'; }));
__register('s/circular', live((ctx) => { const c = {}; c.self = c; ctx.publish('room:good', 'ev', c); return 'sent'; }));
__register('s/debounce-bad', live((ctx, t) => { ctx.publishDebounced(t, 'ev', 1, 15); return 'sent'; }));
__register('s/debounce-bigint', live((ctx) => { ctx.publishDebounced('room:deb', 'ev', { n: 1n }, 15); return 'sent'; }));
__register('s/throttle-trail', live((ctx, bad) => { ctx.publishThrottled('room:thr', 'ev', bad ? { n: 1n } : { n: 1 }, 15); return 'sent'; }));
__register('s/batch-helper', live((ctx) => { ctx.batch([{ topic: 'room:ok', event: 'e', data: 1 }, { topic: 'room:bad"x', event: 'e', data: 2 }]); return 'sent'; }));
__register('s/signal-bad', live((ctx) => { ctx.signal('u1', 'bad"ev', 1); return 'sent'; }));
__register('s/ping', live(() => 'pong'));
__register('s/lazy-fail', Object.assign(() => Promise.reject(new Error('import failed')), { __lazy: true }));

const room = live.room({
	topic: (_ctx, id) => 'room:' + id,
	topicArgs: 1,
	init: () => [],
	actions: { send: (ctx, _id, msg) => { ctx.publish('msg', { msg }); return 'ok'; } }
});
__register('s/room/__data', room.__dataStream);
__register('s/room/__action/send', room.__actions.send);

const agg = live.aggregate('room:agg-src', {
	n: { init: () => 0, reduce: () => { throw new Error('bad reducer'); } }
}, { topic: 'room:agg-out' });
__register('s/agg', agg);
__registerAggregate('s/agg', agg);
__register('s/fire-agg', live((ctx) => { ctx.publish('room:agg-src', 'tick', 1); return 'ok'; }));

ws = new WebSocket(server.url.replace(/^http/, 'ws') + '/ws');
const replies = new Map();
await new Promise((resolve, reject) => {
	ws.addEventListener('open', resolve, { once: true });
	ws.addEventListener('error', reject, { once: true });
});
ws.addEventListener('message', (ev) => {
	const f = JSON.parse(String(ev.data));
	if (f.topic === '__rpc') {
		const r = replies.get(f.event);
		if (r) { replies.delete(f.event); r(f.data); }
	}
});
ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
await new Promise((r) => setTimeout(r, 15));

let seq = 0;
function call(rpc, args = [], extra = {}) {
	const id = 'c' + (++seq);
	return new Promise((resolve) => {
		replies.set(id, resolve);
		ws.send(JSON.stringify({ rpc, id, args, ...extra }));
	});
}

const results = {};
results.quote = (await call('s/plain', ['room:4"2', 'ev'])).code;
results.backslash = (await call('s/plain', ['room:4\\\\2', 'ev'])).code;
results.newline = (await call('s/plain', ['room:4\\n2', 'ev'])).code;
results.badEvent = (await call('s/plain', ['room:ok', 'ev"bad'])).code;
results.undefTopic = (await call('s/undef')).code;
results.caught = (await call('s/caught', ['room:4"2'])).data;
results.validated = (await call('s/validated', ['4"2'])).code;
results.roomAction = (await call('s/room/__action/send', ['4"2', 'hi'])).code;
results.roomSub = (await call('s/room/__data', ['4"2'], { stream: true })).code;
results.debounceBad = (await call('s/debounce-bad', ['room:4"2'])).code;
results.batchHelper = (await call('s/batch-helper')).code;
results.signalBad = (await call('s/signal-bad')).code;
results.lazyFail = (await call('s/lazy-fail')).code;

// Batch frame & volatile frame
const batchDone = new Promise((resolve) => replies.set('__batch', resolve));
ws.send(JSON.stringify({ batch: [{ rpc: 's/plain', id: 'bf1', args: ['room:4"2', 'ev'] }, { rpc: 's/ping', id: 'bf2', args: [] }] }));
const batchRes = await batchDone;
results.batchFrame = [batchRes.batch[0].code, batchRes.batch[1].data];

ws.send(JSON.stringify({ rpc: 's/plain', args: ['room:4"2', 'ev'] }));

// Deferred bad-data cases (microtask + timers + aggregate)
await call('s/bigint');
await call('s/circular');
await call('s/debounce-bigint');
await call('s/throttle-trail', [false]);
await call('s/throttle-trail', [true]);
await call('s/fire-agg');

// Top-level publish
try { publish('bad"top', 'ev', 1); results.topPublish = 'NO_THROW'; }
catch (err) { results.topPublish = err instanceof LiveError ? err.code : 'OTHER'; }

await new Promise((r) => setTimeout(r, 80));
results.finalPing = (await call('s/ping')).data;
results.uncaught = uncaught;
results.unhandled = unhandled;
results.reportedCount = reported.length;

console.log('RESULT:' + JSON.stringify(results));
} finally {
	try { ws?.close(); } catch {}
	await server.close();
}
`;

		const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
			cwd: repoRoot,
			env: { ...process.env, NODE_ENV: 'production' },
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => { stdout += d.toString(); });
		child.stderr.on('data', (d) => { stderr += d.toString(); });

		const [code] = await once(child, 'exit');
		expect(code, `stderr: ${stderr}\nstdout: ${stdout}`).toBe(0);
		const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT:'));
		expect(line, `stdout: ${stdout}\nstderr: ${stderr}`).toBeTruthy();
		const res = JSON.parse(line.slice('RESULT:'.length));

		expect(res.uncaught).toBe(0);
		expect(res.unhandled).toBe(0);
		expect(res.quote).toBe('INVALID_TOPIC');
		expect(res.backslash).toBe('INVALID_TOPIC');
		expect(res.newline).toBe('INVALID_TOPIC');
		expect(res.badEvent).toBe('INVALID_EVENT');
		expect(res.undefTopic).toBe('INVALID_TOPIC');
		expect(res.caught).toBe('INVALID_TOPIC');
		expect(res.validated).toBe('INVALID_TOPIC');
		expect(res.roomAction).toBe('INVALID_TOPIC');
		expect(res.roomSub).toBe('INVALID_TOPIC');
		expect(res.debounceBad).toBe('INVALID_TOPIC');
		expect(res.batchHelper).toBe('INVALID_TOPIC');
		expect(res.signalBad).toBe('INVALID_EVENT');
		expect(res.lazyFail).toBe('INTERNAL_ERROR');
		expect(res.batchFrame).toEqual(['INVALID_TOPIC', 'pong']);
		expect(res.topPublish).toBe('INVALID_TOPIC');
		expect(res.reportedCount).toBeGreaterThanOrEqual(5);
		expect(res.finalPing).toBe('pong');
	}, 20000);
});
