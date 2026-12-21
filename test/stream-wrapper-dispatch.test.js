import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

const wrappers = [
	['unwrapped', (_api, stream) => stream],
	['scoped', (api, stream) => api.live.scoped((ctx) => ctx.user.id === 'reader', stream)],
	['gate', (api, stream) => api.live.gate((ctx) => ctx.user.id === 'reader', stream)],
	['pipe', (api, stream) => api.pipe(stream, { transformInit: (value) => value })],
	['breaker', (api, stream) => api.live.breaker({ breaker: { isOpen: () => false } }, stream)],
	['scoped(gate)', (api, stream) => api.live.scoped((ctx) => ctx.user.id === 'reader', api.live.gate((ctx) => ctx.user.id === 'reader', stream))],
	['gate(scoped)', (api, stream) => api.live.gate((ctx) => ctx.user.id === 'reader', api.live.scoped((ctx) => ctx.user.id === 'reader', stream))],
	['pipe(scoped)', (api, stream) => api.pipe(api.live.scoped((ctx) => ctx.user.id === 'reader', stream), { transformInit: (value) => value })],
	['scoped(pipe(breaker))', (api, stream) => api.live.scoped((ctx) => ctx.user.id === 'reader', api.pipe(api.live.breaker({ breaker: { isOpen: () => false } }, stream), { transformInit: (value) => value }))]
];

describe.each(wrappers)('%s stream metadata', (name, wrap) => {
	let api, testing, platform, ws;
	let requestId = 0;
	const slug = name.replace(/[^a-z0-9]+/gi, '-');
	const topic = 'wrapped-' + slug;
	const path = 'wrapped/' + slug;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		testing = await import('../src/testing.js');
		platform = mockPlatform();
		ws = mockWs({ id: 'reader' });
		requestId = 0;
	});

	afterEach(() => {
		api.close(ws, { platform });
		api.live.admission(null);
		vi.useRealTimers();
	});

	async function rpc(route, { stream = false, args = [], socket = ws } = {}) {
		const id = String(++requestId);
		expect(api.handleRpc(socket, toArrayBuffer({ rpc: route, id, args, stream }), platform)).toBe(true);
		const reply = () => platform.sent.find((frame) => frame.event === id && frame.data.attach !== true);
		await vi.waitFor(() => expect(reply()).toBeDefined());
		return reply().data;
	}

	it('reloads a subscribed stream when its source is published', async () => {
		let version = 0;
		const source = topic + '-source';
		api.__register(path, wrap(api, api.live.stream(topic, () => ++version, { merge: 'set', invalidateOn: source })));
		api.__register(path + '/change', api.live((ctx) => ctx.publish(source, 'changed', null)));
		expect(await rpc(path, { stream: true })).toMatchObject({ ok: true, data: 1 });
		expect(await rpc(path + '/change')).toMatchObject({ ok: true });
		await vi.waitFor(() => expect(platform.published).toContainEqual(expect.objectContaining({ topic, event: 'refreshed', data: 2 })));
	});

	it('keeps the debounce interval of a fixed-source derived stream and recomputes without throwing on missing ctx', async () => {
		const source = topic + '-changes';
		const compute = vi.fn(() => 'updated');
		const errors = [];
		api.onError((_where, err) => { errors.push(err); });
		const wrapped = wrap(api, api.live.derived([source], compute, { debounce: 40 }));
		api.__register(path, wrapped);
		api.__registerDerived(path, wrapped);
		api._activateDerived(platform);
		vi.useFakeTimers();
		platform.publish(source, 'changed', 1);
		await vi.advanceTimersByTimeAsync(20);
		platform.publish(source, 'changed', 2);
		await vi.advanceTimersByTimeAsync(39);
		expect(compute).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(compute).toHaveBeenCalledTimes(1);
		expect(errors).toEqual([]);
		expect(platform.published).toContainEqual(expect.objectContaining({ topic: path, event: 'set', data: 'updated' }));
	});

	it('keeps the debounce interval of a dynamic derived stream', async () => {
		const compute = vi.fn((_ctx, id) => 'dyn:' + id + ':' + compute.mock.calls.length);
		const wrapped = wrap(api, api.live.derived((id) => [topic + '-dyn:' + id], compute, { debounce: 40 }));
		api.__register(path, wrapped);
		api.__registerDerived(path, wrapped);
		api._activateDerived(platform);

		const sub = await rpc(path, { stream: true, args: ['room-1'] });
		expect(sub).toMatchObject({ ok: true, data: 'dyn:room-1:1' });
		const derivedTopic = sub.topic;
		expect(compute).toHaveBeenCalledTimes(1);

		vi.useFakeTimers();
		platform.publish(topic + '-dyn:room-1', 'changed', 1);
		await vi.advanceTimersByTimeAsync(20);
		platform.publish(topic + '-dyn:room-1', 'changed', 2);
		await vi.advanceTimersByTimeAsync(39);
		expect(compute).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(compute).toHaveBeenCalledTimes(2);
		expect(platform.published).toContainEqual(expect.objectContaining({ topic: derivedTopic, event: 'set', data: 'dyn:room-1:2' }));
	});

	it('honors the declared class before calling the loader or joining the topic', async () => {
		platform.pressure = { reason: 'busy' };
		api.live.admission({ classes: { background: () => true } });
		const load = vi.fn(() => 'report');
		api.__register(path, wrap(api, api.live.stream(topic, load, { classOfService: 'background' })));
		expect(await rpc(path, { stream: true })).toMatchObject({ ok: false, code: 'OVERLOADED' });
		expect(load).not.toHaveBeenCalled();
		expect(ws.isSubscribed(topic)).toBe(false);
	});

	it('coalesces a publish to its local subscriber by the declared key', async () => {
		api.__register(path, wrap(api, api.live.stream(topic, () => null, { merge: 'set', coalesceBy: (row) => row.id })));
		api.__register(path + '/quote', api.live((ctx) => ctx.publish(topic, 'set', { id: 'asset', price: 7 })));
		expect(await rpc(path, { stream: true })).toMatchObject({ ok: true });
		expect(await rpc(path + '/quote')).toMatchObject({ ok: true });
		expect(platform.coalesced).toContainEqual(expect.objectContaining({ ws, key: topic + '\0asset', data: { id: 'asset', price: 7 } }));
	});

	it('seeds a fresh flag subscriber from the latest replayed value and keeps flag helpers', async () => {
		const entries = [{ event: 'set', data: true, seq: 4 }];
		platform.replay = { since: async () => entries, seq: async () => 4 };
		const flag = wrap(api, api.live.flag(topic, false));
		expect(typeof flag.get).toBe('function');
		expect(typeof flag.set).toBe('function');
		expect(flag.get()).toBe(false);
		api.__register(path, flag);
		expect(await rpc(path, { stream: true })).toMatchObject({ ok: true, replay: true, data: entries, seq: 4 });
	});

	it('reduces single-state aggregate source events identically through createTestEnv and __registerAggregate', async () => {
		const source = topic + '-orders';
		const outTopic = topic + '-agg';
		const agg = wrap(api, api.live.aggregate(source, {
			count: { init: () => 0, reduce: (n) => n + 1 },
			total: { init: () => 0, reduce: (sum, _ev, d) => sum + d.amount }
		}, { topic: outTopic }));

		const env = testing.createTestEnv();
		env.register('metrics', { summary: agg });
		const client = env.connect({ id: 'reader' });
		const sub = client.subscribe('metrics/summary');
		await sub.waitFor((v) => v && v.count === 0);

		env.platform.publish(source, 'created', { amount: 15 });
		env.platform.publish(source, 'created', { amount: 25 });
		await sub.waitFor((v) => v && v.count === 2 && v.total === 40);
		expect(sub.value).toEqual({ count: 2, total: 40 });
		env.cleanup();
	});

	it('reduces windowed aggregate source events through createTestEnv', async () => {
		const source = topic + '-worders';
		const outTopic = topic + '-wagg';
		const agg = wrap(api, api.live.aggregate(source, {
			count: { init: () => 0, reduce: (n) => n + 1 }
		}, { topic: outTopic, windows: { all: { type: 'lifetime' } } }));

		const env = testing.createTestEnv();
		env.register('metrics', { windowed: agg });
		const client = env.connect({ id: 'reader' });
		const sub = client.subscribe('metrics/windowed/__window/all');
		await sub.waitFor((v) => v && v.count === 0);

		env.platform.publish(source, 'created', {});
		await sub.waitFor((v) => v && v.count === 1);
		expect(sub.value).toEqual({ count: 1 });
		env.cleanup();
	});

	it('keeps room owner and presence sub-streams working without a replay backend', async () => {
		const room = api.live.room({
			topic: () => topic, topicArgs: 0, init: () => [],
			owner: true, presence: () => ({ name: 'reader' })
		});
		const ownerTopic = topic + ':owner';
		api.__register(path + '/__data', room.__dataStream);
		api.__register(path + '/__owner', wrap(api, room.__ownerStream));
		api.__register(path + '/__presence', wrap(api, room.__presenceStream));

		expect(await rpc(path + '/__data', { stream: true })).toMatchObject({ ok: true, data: [] });
		expect(await rpc(path + '/__owner', { stream: true })).toMatchObject({ ok: true, topic: ownerTopic, data: { key: 'reader' } });
		expect(await rpc(path + '/__presence', { stream: true })).toMatchObject({ ok: true, topic: topic + ':presence' });
	});
});

describe('stream route options through live.breaker', () => {
	let api, testing, platform, ws1, ws2;
	let requestId = 0;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		testing = await import('../src/testing.js');
		platform = mockPlatform();
		ws1 = mockWs({ id: 'u1' });
		ws2 = mockWs({ id: 'u2' });
		requestId = 0;
	});

	afterEach(() => {
		api.close(ws1, { platform });
		api.close(ws2, { platform });
		api.realtime({ rpc: null });
		vi.useRealTimers();
	});

	function sendStream(ws, route) {
		const id = String(++requestId);
		expect(api.handleRpc(ws, toArrayBuffer({ rpc: route, id, args: [], stream: true }), platform)).toBe(true);
		return {
			id,
			wait: async () => {
				const reply = () => platform.sent.find((frame) => frame.event === id && frame.data.attach !== true);
				await vi.waitFor(() => expect(reply()).toBeDefined());
				return reply().data;
			}
		};
	}

	it('honors perRouteConcurrent on a stream wrapped in live.breaker through dispatch', async () => {
		api.realtime({ rpc: { maxQueue: 0 } });
		let releaseCurrent = null;
		const stream = api.live.breaker(
			{ breaker: { isOpen: () => false } },
			api.live.stream('breaker-conc', async () => {
				await new Promise((resolve) => { releaseCurrent = resolve; });
				return ['ok'];
			}, { perRouteConcurrent: 1 })
		);
		api.__register('brk/conc', stream);

		const first = sendStream(ws1, 'brk/conc');
		await vi.waitFor(() => expect(releaseCurrent).toBeTypeOf('function'));

		// Second concurrent subscribe exceeds perRouteConcurrent: 1 with maxQueue: 0.
		const second = sendStream(ws2, 'brk/conc');
		expect(await second.wait()).toMatchObject({ ok: false, code: 'OVERLOADED' });

		const done1 = releaseCurrent;
		releaseCurrent = null;
		done1();
		expect(await first.wait()).toMatchObject({ ok: true, data: ['ok'] });

		// Once the first settles, the permit is returned and a subsequent subscribe succeeds.
		const third = sendStream(ws2, 'brk/conc');
		await vi.waitFor(() => expect(releaseCurrent).toBeTypeOf('function'));
		const done3 = releaseCurrent;
		releaseCurrent = null;
		done3();
		expect(await third.wait()).toMatchObject({ ok: true, data: ['ok'] });
	});

	it('honors a declared stream timeout longer than the worker default through live.breaker', async () => {
		vi.useFakeTimers();
		api.realtime({ rpc: { timeout: 250 } });
		const closed = { isOpen: () => false };

		let shortAborted = false;
		let longAborted = false;
		let finishShort;
		let finishLong;

		api.__register('brk/default-timeout', api.live.breaker(
			{ breaker: closed },
			api.live.stream('brk-short', async (ctx) => {
				ctx.abortSignal.addEventListener('abort', () => { shortAborted = true; }, { once: true });
				await new Promise((resolve) => { finishShort = resolve; });
				return { aborted: shortAborted };
			})
		));
		api.__register('brk/long-timeout', api.live.breaker(
			{ breaker: closed },
			api.live.stream('brk-long', async (ctx) => {
				ctx.abortSignal.addEventListener('abort', () => { longAborted = true; }, { once: true });
				await new Promise((resolve) => { finishLong = resolve; });
				return { aborted: longAborted };
			}, { timeout: 1500 })
		));

		const shortReq = sendStream(ws1, 'brk/default-timeout');
		const longReq = sendStream(ws2, 'brk/long-timeout');
		await vi.advanceTimersByTimeAsync(0);
		expect(finishShort).toBeTypeOf('function');
		expect(finishLong).toBeTypeOf('function');

		// Advance past the 250ms worker default (plus one 250ms deadline tick), still well under 1500ms.
		await vi.advanceTimersByTimeAsync(600);
		expect(shortAborted).toBe(true);
		expect(longAborted).toBe(false);

		finishShort();
		finishLong();
		await vi.advanceTimersByTimeAsync(0);
		expect(platform.sent.find((f) => f.event === shortReq.id && f.data.attach !== true)?.data).toMatchObject({ ok: true, data: { aborted: true } });
		expect(platform.sent.find((f) => f.event === longReq.id && f.data.attach !== true)?.data).toMatchObject({ ok: true, data: { aborted: false } });
	});

	it('still refuses live.breaker around a windowed aggregate wrapped in live.scoped', async () => {
		const winAgg = api.live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'w-brk-scoped', windows: { all: { type: 'lifetime' } } });
		const scopedWin = api.live.scoped((ctx) => Boolean(ctx.user), winAgg);
		const gatedScopedWin = api.live.gate(() => true, scopedWin);
		const pipedScopedWin = api.pipe(scopedWin, { transformInit: (value) => value });
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, scopedWin)).toThrow('[REALTIME-ERR-BREAKER-AROUND-SCOPED]');
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, gatedScopedWin)).toThrow('[REALTIME-ERR-BREAKER-AROUND-SCOPED]');
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, pipedScopedWin)).toThrow('[REALTIME-ERR-BREAKER-AROUND-SCOPED]');
		// Each window carries the scoped layer its root chain records.
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, pipedScopedWin.__windowStreams.all)).toThrow('[REALTIME-ERR-BREAKER-AROUND-SCOPED]');
	});

	it('marks live.breaker(opts, plainCallback) as live so createTestEnv registers and calls it', async () => {
		const op = api.live.breaker({ breaker: { isOpen: () => false } }, async (ctx, value) => `${ctx.user.id}:${value}`);
		expect(op.__isLive).toBe(true);

		const env = testing.createTestEnv();
		env.register('brk', { op });
		const client = env.connect({ id: 'alice' });
		expect(await client.call('brk/op', 'ok')).toBe('alice:ok');
		env.cleanup();
	});

	it('keeps context-free pipes and the breaker on a gated derived recompute for each subscriber', async () => {
		let open = false;
		let failures = 0;
		let runs = 0;
		let value = 1;
		const cb = {
			isOpen: () => open,
			failure: () => { failures++; }
		};
		const derived = api.live.breaker(
			{ breaker: cb, fallback: [{ id: 'fb', owner: 'alice' }] },
			api.live.gate(() => true, api.pipe(
				api.live.derived(['brk-pipe-src'], async () => {
					runs++;
					return [{ id: 'a' + value }, { id: 'b' + value }];
				}),
				api.pipe.limit(1)
			))
		);

		const env = testing.createTestEnv();
		env.register('brk', { derived });
		try {
			const readers = ['alice', 'bob'].map(id => env.connect({ id }).subscribe('brk/derived'));
			async function expectRows(expected) {
				for (const reader of readers) {
					await reader.waitFor(v => Array.isArray(v) && v.some(item => item.id === expected));
					expect(reader.value.map(item => item.id)).toEqual([expected]);
				}
			}
			await expectRows('a1');
			expect(runs).toBe(2);
			value = 2;
			env.platform.publish('brk-pipe-src', 'updated', {});
			await expectRows('a2');
			expect(runs).toBe(3);
			open = true;
			env.platform.publish('brk-pipe-src', 'updated', {});
			await new Promise(r => setTimeout(r, 30));
			// An open breaker fallback does not overwrite already-loaded rows on subscribers.
			for (const reader of readers) {
				expect(reader.value.map(item => item.id)).toEqual(['a2']);
			}
			expect(runs).toBe(3);
			expect(failures).toBe(0);
		} finally { env.cleanup(); }
	});

	it('refuses a subscriber-dependent pipe on a fixed-source derived declaration or loader', () => {
		const filter = api.pipe.filter((ctx, item) => item.group === ctx.user.group);
		const load = () => [];
		const declarations = [
			() => api.pipe(api.live.derived(['rows'], load), filter),
			() => api.live.derived(['rows'], api.pipe(load, filter))
		];
		for (const declare of declarations) {
			expect(declare).toThrow(expect.objectContaining({ code: 'VALIDATION', message: expect.stringContaining('context-free pipe transforms') }));
		}
	});
});
