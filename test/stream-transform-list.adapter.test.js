import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { __stream, __rpc } from '../src/client.js';
import {
	live,
	publish,
	realtime,
	setBus,
	__register,
	__registerCron,
	_clearCron,
	_prepareHmr,
	_resetCoalesceRegistry,
	_resetRedactRegistry,
	_resetReplayRouting,
	_resetTransformRegistry,
	_resetLifecycle
} from '../src/server.js';
import { _tickCron } from '../src/server/cron-engine.js';

const servers = [];
const sockets = [];
const buses = [];
const redisClients = [];
const cleanups = [];

beforeEach(() => {
	_resetLifecycle();
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) {
		try { await fn(); } catch {}
	}
	setBus(null);
	_clearCron();
	for (const ws of sockets.splice(0)) {
		if (ws.readyState !== WebSocket.CLOSED) ws.close();
	}
	await Promise.all(buses.splice(0).map((b) => b.deactivate().catch(() => {})));
	await Promise.all(redisClients.splice(0).map((c) => c.close?.().catch?.(() => {})));
	for (const srv of servers.splice(0)) await srv.close();
	_prepareHmr();
	_resetCoalesceRegistry();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetReplayRouting();
	_resetLifecycle();
});

async function waitFor(predicate, label, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function openClient(url) {
	const frames = [];
	const ws = new WebSocket(url);
	sockets.push(ws);
	ws.addEventListener('message', ({ data }) => {
		const parsed = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
		if (parsed.type === 'batch' && Array.isArray(parsed.events)) frames.push(...parsed.events);
		else frames.push(parsed);
	});
	await waitFor(() => ws.readyState === WebSocket.OPEN, 'websocket open');
	return {
		ws,
		frames,
		rpc(rpc, args = [], stream = false, extra = {}) {
			const id = 'id-' + Math.random().toString(36).slice(2, 10);
			ws.send(JSON.stringify({ rpc, id, args, ...(stream ? { stream: true } : {}), ...extra }));
			return waitFor(() => frames.find((f) => f.topic === '__rpc' && f.event === id), `rpc ${rpc}`).then(
				() => frames.find((f) => f.topic === '__rpc' && f.event === id).data
			);
		}
	};
}

describe('stream transform on list and nullish live events (real adapter)', () => {
	it('projects list events item-by-item on set, presence, and cursor streams to match initial load on the real client', async () => {
		const rawRows = [
			{ record_id: 'a1', key: 'a1', label: 'Alpha', secret: 'top-secret-1' },
			{ record_id: 'b2', key: 'b2', label: 'Beta', secret: 'top-secret-2' }
		];
		const updatedRows = [
			{ record_id: 'c3', key: 'c3', label: 'Gamma', secret: 'top-secret-3' },
			{ record_id: 'd4', key: 'd4', label: 'Delta', secret: 'top-secret-4' }
		];
		const pickRow = (row) => ({ key: row.record_id, label: row.label });

		__register('list/set', live.stream('list:set', () => rawRows, { merge: 'set', transform: pickRow }));
		__register('list/presence', live.stream('list:presence', () => rawRows, { merge: 'presence', transform: pickRow }));
		__register('list/cursor', live.stream('list:cursor', () => rawRows, { merge: 'cursor', transform: pickRow }));
		__register('list/pushAll', live((ctx, rows) => {
			ctx.publish('list:set', 'set', rows);
			ctx.publish('list:presence', 'set', rows);
			ctx.publish('list:cursor', 'set', rows);
			return true;
		}));

		const server = await createTestServer({ handler: realtime() });
		servers.push(server);

		const conn = connect({ url: server.wsUrl });
		cleanups.push(() => conn.close());

		const setStore = __stream('list/set', { merge: 'set' });
		const presenceStore = __stream('list/presence', { merge: 'presence' });
		const cursorStore = __stream('list/cursor', { merge: 'cursor' });
		const pushAll = __rpc('list/pushAll');

		const unsubSet = setStore.subscribe(() => {});
		const unsubPres = presenceStore.subscribe(() => {});
		const unsubCur = cursorStore.subscribe(() => {});
		cleanups.push(unsubSet, unsubPres, unsubCur);

		const expectedInit = [
			{ key: 'a1', label: 'Alpha' },
			{ key: 'b2', label: 'Beta' }
		];
		const expectedUpdated = [
			{ key: 'c3', label: 'Gamma' },
			{ key: 'd4', label: 'Delta' }
		];

		await waitFor(
			() => Array.isArray(get(setStore)) && Array.isArray(get(presenceStore)) && Array.isArray(get(cursorStore)),
			'initial stream loads'
		);
		expect(get(setStore)).toEqual(expectedInit);
		expect(get(presenceStore)).toEqual(expectedInit);
		expect(get(cursorStore)).toEqual(expectedInit);

		expect(await pushAll(updatedRows)).toBe(true);
		await waitFor(
			() => JSON.stringify(get(setStore)) === JSON.stringify(expectedUpdated)
				&& JSON.stringify(get(presenceStore)) === JSON.stringify(expectedUpdated)
				&& JSON.stringify(get(cursorStore)) === JSON.stringify(expectedUpdated),
			'live set list projection on all three streams'
		);
		expect(get(setStore)).toEqual(expectedUpdated);
		expect(get(presenceStore)).toEqual(expectedUpdated);
		expect(get(cursorStore)).toEqual(expectedUpdated);
	});

	it('strips secret fields from list events across all ctx helpers, publish(), cron, and inbound webhooks', async () => {
		const stripSecret = ({ secret, ...row }) => row;
		const makeRows = (tag) => [
			{ id: tag + '-1', title: tag + ' one', secret: 'LEAK-' + tag + '-1' },
			{ id: tag + '-2', title: tag + ' two', secret: 'LEAK-' + tag + '-2' }
		];
		const expectedRows = (tag) => [
			{ id: tag + '-1', title: tag + ' one' },
			{ id: tag + '-2', title: tag + ' two' }
		];

		__register('strip/stream', live.stream('strip:feed', () => [], { merge: 'set', transform: stripSecret }));
		__register('strip/emit', live((ctx, kind) => {
			const rows = makeRows(kind);
			if (kind === 'publish') ctx.publish('strip:feed', 'set', rows);
			else if (kind === 'batch-list') ctx.batch([{ topic: 'strip:feed', event: 'set', data: rows }]);
			else if (kind === 'batch-cb') ctx.batch((b) => { b.publish('strip:feed', 'set', rows); });
			else if (kind === 'publishBatched') ctx.publishBatched([{ topic: 'strip:feed', event: 'set', data: rows }]);
			else if (kind === 'throttled') ctx.publishThrottled('strip:feed', 'set', rows, 20);
			else if (kind === 'debounced') ctx.publishDebounced('strip:feed', 'set', rows, 20);
			return true;
		}));

		const cronDef = live.cron('* * * * *', 'strip:feed', () => makeRows('cron'));
		__registerCron('strip/cron', cronDef);

		const webhookHandler = live.webhook('strip:feed', {
			verify: ({ body }) => JSON.parse(body),
			transform: (rows) => ({ event: 'set', data: rows })
		});

		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		const client = await openClient(server.wsUrl);
		expect((await client.rpc('strip/stream', [], true)).ok).toBe(true);

		const expectNextSet = async (tag) => {
			await waitFor(
				() => client.frames.some((f) => f.topic === 'strip:feed' && f.event === 'set' && Array.isArray(f.data) && f.data[0]?.id === tag + '-1'),
				`frame for ${tag}`
			);
			const frame = client.frames.find((f) => f.topic === 'strip:feed' && f.event === 'set' && Array.isArray(f.data) && f.data[0]?.id === tag + '-1');
			expect(frame.data).toEqual(expectedRows(tag));
		};

		for (const kind of ['publish', 'batch-list', 'batch-cb', 'publishBatched', 'throttled', 'debounced']) {
			expect((await client.rpc('strip/emit', [kind])).ok).toBe(true);
			await expectNextSet(kind);
		}

		// Top-level publish() helper.
		expect(publish('strip:feed', 'set', makeRows('helper'))).toBe(true);
		await expectNextSet('helper');

		// live.cron tick (invoke _tickCron() directly so the test does not depend on the 1s startup timer).
		await _tickCron();
		await expectNextSet('cron');

		// Inbound live.webhook.
		const whRes = await webhookHandler.handle({
			body: JSON.stringify(makeRows('webhook')),
			headers: {},
			platform: server.platform
		});
		expect(whRes.status).toBe(200);
		await expectNextSet('webhook');

		// No frame on the wire may carry any secret value or numeric-indexed rest artifact.
		const rawWire = JSON.stringify(client.frames);
		expect(rawWire).not.toContain('LEAK-');
		expect(rawWire).not.toContain('"secret"');
		expect(rawWire).not.toContain('"0":');
	});

	it('passes null and undefined through transform and piiRedact functions without throwing, while still failing closed on bad array rows', async () => {
		const transformSeen = [];
		const redactSeen = [];
		const onErrorHits = [];

		__register('nullish/transform', live.stream('nullish:transform', () => null, {
			merge: 'set',
			transform: ({ secret, ...row }) => {
				transformSeen.push(row);
				if (row.boom) throw new Error('bad row');
				return row;
			}
		}));
		__register('nullish/redact', live.stream('nullish:redact', () => null, {
			merge: 'set',
			piiRedact: ({ email, ...row }) => {
				redactSeen.push(row);
				return { ...row, email: '***' };
			}
		}));
		__register('nullish/onError', live.stream('nullish:err', () => [], {
			merge: 'set',
			transform: (row) => {
				if (row.boom) throw new Error('row failure');
				return { id: row.id };
			},
			onError: (err, _ctx, topic) => { onErrorHits.push({ message: err.message, topic }); }
		}));
		__register('nullish/clear', live((ctx, target, value, mode) => {
			const payload = value === '__undef__' ? undefined : value;
			if (mode === 'batch') return ctx.batch([{ topic: target, event: 'set', data: payload }]);
			if (mode === 'batched') return ctx.publishBatched([{ topic: target, event: 'set', data: payload }]);
			return ctx.publish(target, 'set', payload);
		}));

		const server = await createTestServer({ handler: realtime() });
		servers.push(server);
		const client = await openClient(server.wsUrl);

		const initT = await client.rpc('nullish/transform', [], true);
		expect(initT.ok).toBe(true);
		expect(initT.data).toBeNull();
		const initR = await client.rpc('nullish/redact', [], true);
		expect(initR.ok).toBe(true);
		expect(initR.data).toBeNull();
		expect((await client.rpc('nullish/onError', [], true)).ok).toBe(true);

		// ctx.publish null and real undefined (via sentinel) on both transform and piiRedact streams.
		expect((await client.rpc('nullish/clear', ['nullish:transform', null, 'publish'])).ok).toBe(true);
		expect((await client.rpc('nullish/clear', ['nullish:redact', null, 'publish'])).ok).toBe(true);
		expect((await client.rpc('nullish/clear', ['nullish:transform', '__undef__', 'publish'])).ok).toBe(true);
		expect((await client.rpc('nullish/clear', ['nullish:redact', '__undef__', 'publish'])).ok).toBe(true);

		// ctx.batch, ctx.publishBatched, and top-level publish() with null and undefined.
		expect((await client.rpc('nullish/clear', ['nullish:transform', null, 'batch'])).ok).toBe(true);
		expect((await client.rpc('nullish/clear', ['nullish:transform', '__undef__', 'batch'])).ok).toBe(true);
		expect((await client.rpc('nullish/clear', ['nullish:redact', null, 'batched'])).ok).toBe(true);
		expect((await client.rpc('nullish/clear', ['nullish:redact', '__undef__', 'batched'])).ok).toBe(true);
		expect(publish('nullish:transform', 'set', null)).toBe(true);
		expect(publish('nullish:transform', 'set', undefined)).toBe(true);
		expect(publish('nullish:redact', 'set', null)).toBe(true);
		expect(publish('nullish:redact', 'set', undefined)).toBe(true);

		await waitFor(() => client.frames.filter((f) => f.topic === 'nullish:transform' && f.event === 'set').length >= 6, 'nullish:transform nullish frames');
		await waitFor(() => client.frames.filter((f) => f.topic === 'nullish:redact' && f.event === 'set').length >= 6, 'nullish:redact nullish frames');

		const tFrames = client.frames.filter((f) => f.topic === 'nullish:transform' && f.event === 'set');
		const rFrames = client.frames.filter((f) => f.topic === 'nullish:redact' && f.event === 'set');
		expect(tFrames).toHaveLength(6);
		expect(rFrames).toHaveLength(6);
		expect(tFrames.every((f) => f.data == null)).toBe(true);
		expect(rFrames.every((f) => f.data == null)).toBe(true);
		expect(transformSeen).toEqual([]);
		expect(redactSeen).toEqual([]);

		// Negative path: throwing on an element inside an array drops the whole array without leaking raw data.
		const failRes = await client.rpc('nullish/clear', ['nullish:transform', [{ id: '1', secret: 'SHOULD-NOT-LEAK', boom: true }], 'publish']);
		expect(failRes.ok).toBe(false);
		expect(JSON.stringify(client.frames)).not.toContain('SHOULD-NOT-LEAK');

		// Negative path with onError: drops silently and calls onError.
		expect((await client.rpc('nullish/clear', ['nullish:err', [{ id: '1' }, { id: '2', boom: true }], 'publish'])).ok).toBe(true);
		expect(onErrorHits).toEqual([{ message: 'row failure', topic: 'nullish:err' }]);
		expect(client.frames.some((f) => f.topic === 'nullish:err' && f.event === 'set')).toBe(false);
	});

	it('runs piiRedact after transform on the whole projected list, preserves raw input for coalesceBy, and sends projected lists to replay and Redis bus', async () => {
		const coalesceInputs = [];
		const redactInputs = [];
		const replayRedactInputs = [];
		const rawRows = [
			{ record_id: 'u1', email: 'a@example.com', secret: 'RAW-SECRET-A', bucket: 'k1' },
			{ record_id: 'u2', email: 'b@example.com', secret: 'RAW-SECRET-B', bucket: 'k1' }
		];
		const expectedProjected = [
			{ id: 'u1', email: '***' },
			{ id: 'u2', email: '***' }
		];

		__register('order/coalesced', live.stream('order:coalesced', () => [], {
			merge: 'set',
			coalesceBy: (value) => {
				coalesceInputs.push(value);
				return Array.isArray(value) ? value[0]?.bucket : 'single';
			},
			transform: ({ secret, record_id, email }) => ({ id: record_id, email }),
			piiRedact: (list) => {
				redactInputs.push(list);
				expect(Array.isArray(list)).toBe(true);
				return list.map((row) => ({ ...row, email: '***' }));
			}
		}));

		__register('order/replay', live.stream('order:replay', () => [], {
			merge: 'set',
			replay: true,
			transform: ({ secret, record_id, email }) => ({ id: record_id, email }),
			piiRedact: (list) => {
				replayRedactInputs.push(list);
				return list.map((row) => ({ ...row, email: '***' }));
			}
		}));
		__register('order/emit', live((ctx, topic, rows) => {
			ctx.publish(topic, 'set', rows);
			return true;
		}));

		let busA = null;
		let busB = null;
		const redisPayloads = [];
		const channelPrefix = 'list-transform-' + Math.random().toString(36).slice(2, 10) + ':';
		let useRealRedis = false;
		try {
			const cA = createRedisClient({ url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' });
			const cB = createRedisClient({ url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' });
			await cA.ready();
			await cB.ready();
			redisClients.push(cA, cB);
			const spySub = cB.duplicate();
			await spySub.psubscribe(channelPrefix + '*');
			spySub.on('pmessage', (_pat, _ch, msg) => redisPayloads.push(msg));
			redisClients.push({ close: () => spySub.quit() });
			busA = createPubSubBus(cA, { prefix: channelPrefix, platformContract: TEST_PLATFORM_CONTRACT });
			busB = createPubSubBus(cB, { prefix: channelPrefix, platformContract: TEST_PLATFORM_CONTRACT });
			buses.push(busA, busB);
			useRealRedis = true;
		} catch {
			// Fall back when Redis is unavailable.
		}

		const replay = createReplay({ size: 10 });
		const serverA = await createTestServer({ handler: realtime({ ...(busA ? { bus: busA } : {}) }) });
		servers.push(serverA);
		serverA.platform.replay = replay;

		if (useRealRedis) {
			const serverB = await createTestServer({
				handler: {
					async init({ platform }) { await busB.activate(platform); },
					async shutdown() { await busB.deactivate(); }
				}
			});
			servers.push(serverB);
		}

		const clientA = await openClient(serverA.wsUrl);
		expect((await clientA.rpc('order/coalesced', [], true)).ok).toBe(true);
		const initialReplay = await clientA.rpc('order/replay', [], true);
		expect(initialReplay.ok).toBe(true);
		redactInputs.length = 0;
		replayRedactInputs.length = 0;

		expect((await clientA.rpc('order/emit', ['order:coalesced', rawRows])).ok).toBe(true);
		expect((await clientA.rpc('order/emit', ['order:replay', rawRows])).ok).toBe(true);

		await waitFor(() => clientA.frames.some((f) => f.topic === 'order:coalesced' && f.event === 'set'), 'coalesced frame');
		await waitFor(() => clientA.frames.some((f) => f.topic === 'order:replay' && f.event === 'set'), 'replay frame');

		// coalesceBy saw the original unprojected array; piiRedact saw the transformed array as one list.
		expect(coalesceInputs).toHaveLength(1);
		expect(coalesceInputs[0]).toEqual(rawRows);
		expect(redactInputs).toEqual([[{ id: 'u1', email: 'a@example.com' }, { id: 'u2', email: 'b@example.com' }]]);
		expect(replayRedactInputs).toEqual([[{ id: 'u1', email: 'a@example.com' }, { id: 'u2', email: 'b@example.com' }]]);

		expect(clientA.frames.find((f) => f.topic === 'order:coalesced' && f.event === 'set').data).toEqual(expectedProjected);
		expect(clientA.frames.find((f) => f.topic === 'order:replay' && f.event === 'set').data).toEqual(expectedProjected);

		// A resuming client receives the projected and redacted list from the replay store.
		const resumedClient = await openClient(serverA.wsUrl);
		const replayed = await resumedClient.rpc('order/replay', [], true, { seq: initialReplay.seq, epoch: initialReplay.epoch });
		expect(replayed.ok).toBe(true);
		expect(replayed.replay).toBe(true);
		expect(replayed.data).toHaveLength(1);
		expect(replayed.data[0].data).toEqual(expectedProjected);
		expect(JSON.stringify(replayed.data)).not.toContain('RAW-SECRET');
		expect(JSON.stringify(replayed.data)).not.toContain('a@example.com');

		if (useRealRedis) {
			await waitFor(() => redisPayloads.some((p) => p.includes('order:replay')), 'Redis bus payload');
			const redisReplay = redisPayloads.find((p) => p.includes('order:replay'));
			expect(redisReplay).toBeTruthy();
			expect(redisReplay).not.toContain('RAW-SECRET');
			expect(redisReplay).not.toContain('a@example.com');
			expect(redisReplay).toContain('"id":"u1"');
			expect(redisReplay).toContain('"email":"***"');
		}
	});

	it('still fails closed on null and undefined when a topic conflicts with its topicMetadata family redactor', async () => {
		vi.resetModules();
		const fresh = await import('../src/server.js');
		fresh._resetLifecycle();
		// A replay-only family owns `fam:`; a second dynamic stream declares piiRedact on the same namespace.
		fresh.__register('conflict/compliant', fresh.live.stream((_ctx, id) => `fam:${id}`, () => [], {
			merge: 'set',
			replay: true
		}));
		fresh.__register('conflict/stream', fresh.live.stream((_ctx, id) => `fam:${id}`, () => [], {
			merge: 'set',
			piiRedact: true
		}));
		fresh.__register('conflict/emit', fresh.live((ctx, value, mode) => {
			const payload = value === '__undef__' ? undefined : value;
			if (mode === 'batch') return ctx.batch([{ topic: 'fam:room1', event: 'set', data: payload }]);
			return ctx.publish('fam:room1', 'set', payload);
		}));

		const replay = createReplay({ size: 5 });
		const server = await createTestServer({
			handler: fresh.realtime({
				topicMetadata: {
					families: [{ prefix: 'fam:', replay: true }]
				}
			})
		});
		servers.push(server);
		server.platform.replay = replay;
		const client = await openClient(server.wsUrl);
		// Subscribe through the family-compliant stream so any leaked publish to fam:room1 would arrive on client.frames.
		const sub = await client.rpc('conflict/compliant', ['room1'], true);
		expect(sub.ok).toBe(true);

		// ctx.publish must throw VALIDATION (RPC ok: false) for both null and undefined.
		const pubNull = await client.rpc('conflict/emit', [null, 'publish']);
		expect(pubNull.ok).toBe(false);
		expect(pubNull.code).toBe('VALIDATION');
		const pubUndef = await client.rpc('conflict/emit', ['__undef__', 'publish']);
		expect(pubUndef.ok).toBe(false);
		expect(pubUndef.code).toBe('VALIDATION');

		// ctx.batch must drop conflicting null/undefined entries without delivering them.
		expect((await client.rpc('conflict/emit', [null, 'batch'])).ok).toBe(true);
		expect((await client.rpc('conflict/emit', ['__undef__', 'batch'])).ok).toBe(true);

		// Top-level publish() must return false (dropped) for conflicting null/undefined.
		expect(fresh.publish('fam:room1', 'set', null)).toBe(false);
		expect(fresh.publish('fam:room1', 'set', undefined)).toBe(false);

		await new Promise((r) => setTimeout(r, 30));
		expect(client.frames.some((f) => f.topic === 'fam:room1')).toBe(false);
		expect(await replay.since('fam:room1', 0)).toEqual([]);
		expect(await replay.seq('fam:room1')).toBe(0);
	});
});
