// A row the application hands to `platform.publish` and its relatives gets the
// stream's transform and redaction once, whatever stands between the handler
// and the wire: a wrapper, a bus, a replay store or a NOTIFY bridge.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import {
	__register, _prepareHmr, _resetLifecycle, _resetRedactRegistry, _resetReplayRouting, _resetTransformRegistry,
	createMessage, handleRpc, live, publish, realtime, setBus, setOperationalEventSink
} from '../src/server.js';

const raw = (id = '1') => ({ id, secret: 'raw' });
/** What `raw()` looks like after one projection. A second one counts up. */
const shown = (id = '1') => ({ id, passes: 1 });
const NOTIFY = Symbol.for('svelte-realtime.project-notify.v1');

const modes = {
	ctx: ctx => ctx.publish('rows', 'updated', raw()),
	ctxBatch: ctx => ctx.batch([{ topic: 'rows', event: 'updated', data: raw() }]),
	ctxBatched: ctx => ctx.publishBatched([{ topic: 'rows', event: 'updated', data: raw() }]),
	publish: ctx => ctx.platform.publish('rows', 'updated', raw()),
	batch: ctx => ctx.platform.batch([{ topic: 'rows', event: 'updated', data: raw() }]),
	batched: ctx => ctx.platform.publishBatched([{ topic: 'rows', event: 'updated', data: raw() }]),
	topic: ctx => ctx.platform.topic('rows').updated(raw()),
	topicPublish: ctx => ctx.platform.topic('rows').publish('updated', raw())
};
const more = {
	batchHook: ctx => ctx.platform.batch([{ topic: 'rows', event: 'updated', data: raw() }, { topic: 'open', event: 'updated', data: raw() }], { onCommit: () => { committed++; } }),
	batchedHook: ctx => ctx.platform.publishBatched([{ topic: 'rows', event: 'updated', data: raw() }, { topic: 'open', event: 'updated', data: raw() }], { onCommit: () => { committed++; } }),
	throttled: ctx => ctx.publishThrottled('rows', 'updated', raw(), 10),
	replayed: modes.ctx
};

let committed = 0;
let servers = [];
let sockets = [];

function declare(options = {}) {
	__register('projection/rows', live.public(live.stream('rows', () => [], {
		merge: 'crud', key: 'id', ...options,
		transform: row => ({ id: row.id, passes: (row.passes ?? 0) + 1 })
	})));
	__register('projection/private', live.public(live.stream('private', () => [], { merge: 'crud', key: 'id', piiRedact: true })));
	__register('projection/open', live.public(live.stream('open', () => [], { merge: 'crud', key: 'id' })));
	__register('projection/send', live.public((ctx, mode) => { (modes[mode] ?? more[mode])(ctx); }));
}

async function start(handler = realtime(), init) {
	const hooks = init ? { ...handler, init(ctx) { init(ctx.platform); return handler.init(ctx); } } : handler;
	const server = await createTestServer({ handler: { ...hooks } });
	servers.push(server);
	const frames = [];
	const ws = new WebSocket(server.wsUrl);
	sockets.push(ws);
	ws.addEventListener('message', ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.type === 'batch') frames.push(...frame.events);
		else frames.push(frame);
	});
	await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
	const call = async (rpc, args = [], stream) => {
		const id = randomUUID();
		ws.send(JSON.stringify({ rpc, id, args, ...(stream && { stream }) }));
		await expect.poll(() => frames.find(frame => frame.event === id), { interval: 5 }).toBeDefined();
		return frames.find(frame => frame.event === id).data;
	};
	for (const path of ['rows', 'private', 'open']) expect(await call('projection/' + path, [], true)).toMatchObject({ ok: true });
	return {
		platform: server.platform,
		call,
		send: async mode => { expect(await call('projection/send', [mode])).toMatchObject({ ok: true }); },
		/** The rows of a topic, once `count` arrived and nothing follows. */
		async rows(topic, count = 1) {
			const seen = () => frames.filter(frame => frame.topic === topic).map(frame => frame.data);
			await expect.poll(() => seen().length, { interval: 5 }).toBeGreaterThanOrEqual(count);
			await new Promise(resolve => setTimeout(resolve, 10));
			return seen();
		}
	};
}

beforeEach(() => { _resetLifecycle(); });
afterEach(async () => {
	setBus(null);
	for (const socket of sockets) socket.close();
	for (const server of servers) await server.close();
	servers = [];
	sockets = [];
	_prepareHmr();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetReplayRouting();
	vi.restoreAllMocks();
});

describe('a row published on the platform itself', () => {
	it.each(Object.keys(modes))('is projected once by %s', async mode => {
		declare();
		const { send, rows } = await start();
		await send(mode);
		expect(await rows('rows')).toEqual([shown()]);
	});

	it('is redacted, also through a copy and a request view of the platform', async () => {
		declare();
		const { platform, rows } = await start();
		const row = { id: '1', passwordHash: 'raw' };
		platform.publish('private', 'updated', row);
		platform.topic('private').created(row);
		Object.create(platform).publish('private', 'updated', row);
		({ ...platform }).publish('private', 'updated', row);
		platform.publish('open', 'updated', row);
		expect(await rows('private', 4)).toEqual([{ id: '1' }, { id: '1' }, { id: '1' }, { id: '1' }]);
		expect(await rows('open')).toEqual([row]);
		expect(row).toEqual({ id: '1', passwordHash: 'raw' });
	});

	it('refuses a transform that returns a promise like publish() does', async () => {
		__register('projection/late', live.stream('late', () => [], { transform: row => Promise.resolve(row) }));
		declare();
		const { platform } = await start();
		expect(() => platform.publish('late', 'updated', raw())).toThrow('synchronous');
		expect(() => platform.batch([{ topic: 'rows', event: 'updated', data: raw() }, { topic: 'late', event: 'updated', data: raw() }])).toThrow('synchronous');
		expect(() => platform.publishBatched([{ topic: 'late', event: 'updated', data: raw() }])).toThrow('synchronous');
	});

	it('keeps the place of an entry its transform drops from a batch', async () => {
		declare();
		__register('projection/picky', live.stream('picky', () => [], {
			transform() { throw new Error('No'); }, onError: async () => { throw new Error('Observer failed'); }
		}));
		const { platform, rows } = await start();
		const committed = [];
		expect(platform.batch([
			{ topic: 'picky', event: 'updated', data: raw() },
			{ topic: 'rows', event: 'updated', data: raw('2') },
			{ topic: 'nobody', event: 'updated', data: raw() },
			{ topic: 'open', event: 'updated', data: raw('3') }
		], { onCommit: ({ index, topic }) => { committed.push([index, topic]); } })).toEqual([false, true, false, true]);
		expect(committed).toEqual([[1, 'rows'], [2, 'nobody'], [3, 'open']]);
		expect(platform.publish('picky', 'updated', raw())).toBe(false);
		expect(await rows('rows')).toEqual([shown('2')]);
	});

	it.each([
		['0011', [2, 3]], ['101', [0, 2]], ['1001', [0, 3]], ['01', [1]], ['000', []], ['0101', [1, 3]]
	])('tells which entries of a batch went out when %s do', async (pattern, sent) => {
		declare();
		__register('projection/some', live.public(live.stream('some', () => [], {
			transform: ({ id, ok }) => { if (!ok) throw new Error('No'); return { id }; }, onError() {}
		})));
		const { platform } = await start();
		const committed = [];
		const messages = [...pattern].map((ok, id) => ({ topic: 'some', event: 'updated', data: { id, ok: ok === '1' } }));
		const results = platform.batch(messages, { onCommit: ({ index, data }) => { committed.push([index, data.id]); } });
		expect(committed).toEqual(sent.map(id => [id, id]));
		expect(results).toHaveLength(pattern.length);
		expect(messages[0].data).toHaveProperty('ok');
	});

	it('leaves a received row and a system frame alone', async () => {
		declare();
		const { platform, rows } = await start();
		platform.deliverReceived('rows', 'updated', shown());
		(platform.deliverReceivedBatch ?? platform.publishBatched).call(platform, [{ topic: 'rows', event: 'updated', data: shown('2'), options: { relay: false, seq: false } }]);
		platform.publish('rows', '__notice', raw('3'));
		platform.publish('rows', 'cleared', null);
		// One entry that is relayed says the batch was made here.
		platform.publishBatched([{ topic: 'rows', event: 'updated', data: raw('4'), options: { relay: false } }, { topic: 'rows', event: 'updated', data: raw('5') }]);
		expect(await rows('rows', 6)).toEqual([shown(), shown('2'), raw('3'), null, shown('4'), shown('5')]);
	});

	it('says once per stream that a row does not fit the projection', async () => {
		declare();
		__register('projection/renamed', live.stream('renamed', () => [], { merge: 'crud', key: 'id', transform: row => ({ id: row.record_id }) }));
		__register('projection/omitted', live.stream((_ctx, room) => 'omitted:' + room, () => [], { merge: 'crud', key: 'id', piiRedact: { fields: { id: 'omit' } } }));
		__register('projection/broken', live.stream('broken', () => [], { piiRedact() { throw new Error('No'); } }));
		__register('projection/strict', live.stream('strict', () => [], { transform: row => ({ name: row.name.trim() }) }));
		const { platform } = await start();
		const records = [];
		const restore = setOperationalEventSink(record => { records.push(record); });
		try {
			platform.publish('renamed', 'updated', { record_id: 1, id: 2 });
			for (let i = 0; i < 2; i++) {
				platform.publish('renamed', 'deleted', { id: 'secret-id' });
				platform.batch([{ topic: 'omitted:' + i, event: 'updated', data: [{ id: 'secret-id' }] }]);
				expect(platform.publish('broken', 'updated', { id: 'secret-id' })).toBe(false);
				expect(() => platform.publish('strict', 'updated', { id: 'secret-id' })).toThrow('trim');
				platform.publish('rows', 'updated', raw());
			}
			await new Promise(resolve => setImmediate(resolve));
		} finally { restore(); }
		const reports = records.filter(record => record.event === 'stream.projection.direct-publish');
		expect(reports.map(record => [record.attributes.stream, record.attributes.reason])).toEqual([
			['projection/renamed', 'missing-key'], ['projection/omitted', 'missing-key'], ['projection/broken', 'failed'], ['projection/strict', 'failed']
		]);
		expect(reports.every(record => record.message.includes('Pass the original row'))).toBe(true);
		expect(JSON.stringify(records)).not.toContain('secret-id');
	});

	it('projects a row again that its transform returned unchanged before', async () => {
		declare();
		const { platform, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { transform: row => (row.secret ? { id: row.id } : row) }));
		const row = { id: '1' };
		platform.publish('open', 'updated', row);
		row.secret = 'raw';
		platform.publish('open', 'updated', row);
		expect(await rows('open', 2)).toEqual([{ id: '1' }, { id: '1' }]);
	});

	it('rests in a replay buffer as it was sent', async () => {
		declare({ replay: true });
		const replay = createReplay({ size: 10 });
		const { send, rows } = await start(realtime(), platform => { platform.replay = replay; });
		await send('ctx');
		expect(await rows('rows')).toEqual([shown()]);
		expect(replay.since('rows', 0).map(event => event.data)).toEqual([shown()]);
	});

	it.each(['the installed platform', 'one given to handleRpc'])('is broadcast once by a slow store, on %s', async kind => {
		declare({ replay: true });
		const hooks = realtime(), targets = new Set();
		let own;
		const WRAPPED = Symbol.for('svelte-adapter-uws-extensions.wrapped-platform.v1');
		const replay = {
			async publish(target, topic, event, data, options) {
				targets.add(target);
				if (kind === 'the installed platform') expect(target[WRAPPED]).toBe(server.platform);
				await new Promise(resolve => setTimeout(resolve, 5));
				return target.publish(topic, event, data, options);
			},
			seq: async () => 0,
			since: async () => null
		};
		const server = await start(kind === 'the installed platform' ? hooks : { ...hooks, message(ws, { data, platform }) {
			own ??= Object.assign(Object.create(platform), { publish: (...args) => platform.publish(...args) });
			handleRpc(ws, data, own);
		} }, platform => { platform.replay = replay; });
		await server.send('ctx');
		await server.send('ctx');
		expect(await server.rows('rows', 2)).toEqual([shown(), shown()]);
		expect(targets.size).toBe(1);
	});

	it('keeps the topic helpers of the last 256 names', async () => {
		const { platform } = await createTestServer({ handler: { ...realtime() } }).then(server => (servers.push(server), server));
		const first = platform.topic('t0'), second = platform.topic('t1');
		for (let i = 2; i < 256; i++) platform.topic('t' + i);
		expect(platform.topic('t0')).toBe(first);
		platform.topic('t256');
		expect(platform.topic('t0')).toBe(first);
		expect(platform.topic('t1')).not.toBe(second);
	});

	it('leaves a topic that starts with __ alone', async () => {
		declare();
		__register('projection/any', live.stream((_ctx, name) => name, () => [], { transform: () => ({}), transformTopic: () => true }));
		const { platform } = await start();
		const sent = [];
		expect(platform.batch([{ topic: '__own', event: 'updated', data: raw() }], { onCommit: ({ data }) => { sent.push(data); } })).toHaveLength(1);
		expect(sent).toEqual([raw()]);
		platform.batch([{ topic: 'own', event: 'updated', data: raw() }], { onCommit: ({ data }) => { sent.push(data); } });
		expect(sent.at(-1)).toEqual({});
	});
});

describe('a wrapper from createMessage({ platform })', () => {
	const relayed = [];
	const forward = (p, publish) => Object.assign(Object.create(p), {
		publish,
		batch: messages => messages.map(({ topic, event, data, options }) => publish(topic, event, data, options)),
		publishBatched: messages => { for (const { topic, event, data, options } of messages) publish(topic, event, data, options); },
		topic: name => ({
			updated: (data, options) => publish(name, 'updated', data, options),
			publish: (event, data, options) => publish(name, event, data, options)
		})
	});
	class Private {
		#platform;
		constructor(platform) { this.#platform = platform; }
		publish(...args) { return this.#platform.publish(...args); }
		batch(...args) { return this.#platform.batch(...args); }
		publishBatched(...args) { return this.#platform.publishBatched(...args); }
		topic(name) { return this.#platform.topic(name); }
	}
	const isolate = p => new Proxy(new Private(p), {
		get(target, key) {
			const value = key in target ? Reflect.get(target, key, target) : p[key];
			return typeof value === 'function' ? value.bind(key in target ? target : p) : value;
		}
	});
	const wrappers = {
		unchanged: p => p,
		inherited: p => Object.create(p),
		proxied: p => new Proxy(p, {}),
		bus: p => forward(p, (topic, event, data, options) => {
			relayed.push(data);
			return p.publish(topic, event, data, options);
		}),
		later: p => forward(p, (...args) => { queueMicrotask(() => p.publish(...args)); return true; }),
		copying: p => forward(p, (topic, event, data, options) => p.publish(topic, event, { ...data }, options)),
		private: isolate
	};

	afterEach(() => { relayed.length = 0; });

	for (const [name, wrap] of Object.entries(wrappers)) {
		it.each(Object.keys(modes))(name + ' passes a row on once projected by %s', async mode => {
			declare();
			const { send, rows } = await start(realtime({ message: createMessage({ platform: wrap }) }));
			await send(mode);
			expect(await rows('rows')).toEqual([shown()]);
			if (name === 'bus') expect(relayed).toEqual([shown()]);
		});
	}

	it.each(Object.keys({ ...modes, ...more }))('counts the topic once when written as documented, by %s', async mode => {
		const text = readFileSync(new URL('../docs/custom-messages.md', import.meta.url), 'utf8');
		const [, code] = /## Wrap the platform[\s\S]*?```js\r?\n([\s\S]*?)```/.exec(text);
		committed = 0;
		const counted = [];
		const hooks = new Function('realtime', 'createMessage', 'metrics', code.replaceAll('export const', 'const') + 'return { open, close, unsubscribe, init, shutdown, message };')(
			realtime, createMessage, { count: topic => { counted.push(topic); } });
		declare(mode === 'replayed' ? { replay: { size: 10 } } : {});
		const replay = mode === 'replayed' ? createReplay({ size: 10 }) : null;
		const { send, rows } = await start(hooks, platform => { if (replay) platform.replay = replay; });
		await send(mode);
		expect(await rows('rows')).toEqual([shown()]);
		const hook = mode.endsWith('Hook');
		expect(counted).toEqual(mode.startsWith('topic') ? [] : hook ? ['rows', 'open'] : ['rows']);
		expect(committed).toBe(hook ? 2 : 0);
	});

	it('may be a spread copy of the platform of the server', async () => {
		declare();
		const hooks = realtime({ message: createMessage({ platform: p => ({ ...p }) }) });
		let base;
		const { platform, send, rows } = await start({ ...hooks, message(ws, ctx) { hooks.message(ws, { ...ctx, platform: base ?? ctx.platform }); } },
			platform => { base = platform; });
		expect(base).toBe(platform);
		await send('ctx');
		await send('topic');
		expect(await rows('rows', 2)).toEqual([shown(), shown()]);
	});

	it('may pass a batch on through its own publish', async () => {
		declare();
		modes.three = ctx => ctx.batch(['1', '2', '3'].map(id => ({ topic: 'rows', event: 'updated', data: raw(id) })));
		const { send, rows } = await start(realtime({ message: createMessage({ platform: p => Object.assign(Object.create(p), {
			publish: (...args) => p.publish(...args),
			batch(messages) { return messages.map(({ topic, event, data, options }) => this.publish(topic, event, { ...data }, options)); }
		}) }) }));
		try { await send('three'); } finally { delete modes.three; }
		expect(await rows('rows', 3)).toEqual([shown('1'), shown('2'), shown('3')]);
	});

	it.each([
		['adds a row to the list', (list, p) => { list.push({ topic: 'rows', event: 'updated', data: raw('own') }); return p.batch(list); }, ['1:1', '2:1', 'own:1']],
		['puts another row into an entry', (list, p) => { list[0].data = raw('own'); return p.batch(list); }, ['own:1', '2:1']],
		['replaces an entry', (list, p) => { list[0] = { topic: 'rows', event: 'updated', data: raw('own') }; return p.batch(list); }, ['own:1', '2:1']],
		['empties the list', (list, p) => p.batch(list.splice(0)), ['1:1', '2:1']],
		['empties the list and sends it later', (list, p) => { const rest = list.splice(0); queueMicrotask(() => p.batch(rest)); return []; }, ['1:1', '2:1']],
		['takes one entry after the other from the list', (list, p) => { for (let entry; (entry = list.shift());) p.publish(entry.topic, entry.event, entry.data); return []; }, ['1:1', '2:1']]
	])('knows the rows it was given when it %s', async (_name, batch, expected) => {
		declare();
		modes.two = ctx => ctx.batch(['1', '2'].map(id => ({ topic: 'rows', event: 'updated', data: raw(id) })));
		const { send, rows } = await start(realtime({ message: createMessage({ platform: p => Object.assign(Object.create(p), { batch: list => batch(list, p) }) }) }));
		try { await send('two'); } finally { delete modes.two; }
		const seen = await rows('rows', expected.length);
		expect(seen.map(({ id, passes }) => id + ':' + passes)).toEqual(expected);
		expect(JSON.stringify(seen)).not.toContain('secret');
	});

	it.each([[1], [2]])('may keep a row and send it from a publish of another one (%s times)', async times => {
		declare();
		const queue = [];
		const { platform, send, rows } = await start(realtime({ message: createMessage({ platform: p => Object.assign(Object.create(p), {
			publish(topic, event, data) {
				queue.push([topic, event, data]);
				if (topic === 'open') for (const args of queue.splice(0)) for (let i = 0; i < times; i++) p.publish(...args);
				return true;
			},
			batch(list) {
				for (const { topic, event, data } of list) this.publish(topic, event, data);
				return this.publish('open', 'updated', { id: 'audit' });
			}
		}) }) }));
		modes.once = ctx => ctx.batch([{ topic: 'rows', event: 'updated', data: raw('kept' + times) }]);
		try { await send('once'); } finally { delete modes.once; }
		expect(await rows('rows', times)).toEqual(Array(times).fill(shown('kept' + times)));
		expect(await rows('open', times)).toEqual(Array(times).fill({ id: 'audit' }));
		// Nothing is left that would let an equal row through.
		platform.publish('rows', 'updated', shown('kept' + times));
		expect((await rows('rows', times + 1)).at(-1)).toEqual({ id: 'kept' + times, passes: 2 });
	});

	it('may send the rows of a batch later from its own publish', async () => {
		declare();
		modes.two = ctx => ctx.batch(['1', '2'].map(id => ({ topic: 'rows', event: 'updated', data: raw(id) })));
		const { platform, send, rows } = await start(realtime({ message: createMessage({ platform: p => Object.assign(Object.create(p), {
			publish(...args) { setTimeout(() => p.publish(...args), 5); return true; },
			batch(list) { return list.map(({ topic, event, data }) => this.publish(topic, event, data)); }
		}) }) }));
		try { await send('two'); } finally { delete modes.two; }
		expect(await rows('rows', 2)).toEqual([shown('1'), shown('2')]);
		platform.publish('rows', 'updated', shown('1'));
		expect((await rows('rows', 3)).at(-1)).toEqual({ id: '1', passes: 2 });
	});

	it('relays no raw row for the first subscriber of a stream whose topics cannot be told', async () => {
		const relayed = [], names = { a: 'opaque-1' };
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		let kept;
		const server = await createTestServer({ handler: { ...realtime({ message: createMessage({ platform: p => forward(p, (topic, event, data, options) => {
			relayed.push(data);
			return p.publish(topic, event, data, options);
		}) }) }) } });
		servers.push(server);
		__register('projection/opaque', live.public(live.stream((_ctx, id) => names[id], ctx => { kept = ctx.platform; return []; }, { transform: ({ id }) => ({ id }) })));
		const ws = new WebSocket(server.wsUrl);
		sockets.push(ws);
		await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
		ws.send(JSON.stringify({ rpc: 'projection/opaque', id: '1', args: ['a'], stream: true }));
		await expect.poll(() => kept).toBeDefined();
		await new Promise(resolve => setTimeout(resolve, 10));
		kept.publish('opaque-1', 'updated', raw());
		expect(relayed).toEqual([{ id: '1' }]);
	});

	it('keeps a reordered batch projected once', async () => {
		declare();
		modes.two = ctx => ctx.platform.batch([{ topic: 'rows', event: 'updated', data: raw('1') }, { topic: 'rows', event: 'updated', data: raw('2') }]);
		const { send, rows } = await start(realtime({ message: createMessage({
			platform: p => Object.assign(Object.create(p), { batch: messages => p.batch([...messages].reverse()) })
		}) }));
		try { await send('two'); } finally { delete modes.two; }
		expect(await rows('rows', 2)).toEqual([shown('2'), shown('1')]);
	});

	it('may be made once, before the first message, and still projects what a handler publishes on it', async () => {
		declare();
		const relayed = [];
		let wrapped;
		const { send, rows } = await start(realtime({ message: createMessage({ platform: () => wrapped }) }), platform => {
			queueMicrotask(() => {
				wrapped = forward(platform, (topic, event, data, options) => { relayed.push(data); return platform.publish(topic, event, data, options); });
			});
		});
		for (const mode of Object.keys(modes)) await send(mode);
		expect(await rows('rows', 8)).toEqual(Array(8).fill(shown()));
		expect(relayed).toEqual(Array(8).fill(shown()));
		// The same methods stay in place for each message, also for code outside of handlers.
		const { publish: method, batch } = wrapped;
		await send('ctx');
		expect([wrapped.publish, wrapped.batch]).toEqual([method, batch]);
		wrapped.publish('rows', 'updated', raw());
		expect(relayed.at(-1)).toEqual(shown());
	});

	it('may keep its state on itself and leave methods out', async () => {
		declare();
		const { send, rows } = await start(realtime({ message: createMessage({ platform: p => Object.assign(Object.create(p), {
			inner: p,
			publish(...args) { return this.inner.publish(...args); },
			batch(...args) { return this.inner.batch(...args); },
			publishBatched: undefined,
			topic(name) { return this.inner.topic(name); }
		}) }) }));
		for (const mode of ['ctx', 'ctxBatch', 'publish', 'batch', 'topic']) await send(mode);
		expect(await rows('rows', 5)).toEqual(Array(5).fill(shown()));
	});

	it('drops what the transform refuses on its topic helpers', async () => {
		declare();
		let result;
		__register('projection/picky', live.public(live.stream('picky', () => [], { transform() { throw new Error('No'); }, onError() {} })));
		__register('projection/refused', live.public(({ platform }) => {
			result = [platform.topic('picky').updated(raw()), platform.topic('picky').publish('updated', raw())];
		}));
		const seen = [];
		const { call } = await start(realtime({ message: createMessage({ platform: p => forward(p, (...args) => { seen.push(args); return p.publish(...args); }) }) }));
		await call('projection/refused');
		expect(result).toEqual([false, false]);
		expect(seen.filter(([topic]) => topic === 'picky')).toEqual([]);
	});

	it('may publish rows of its own, which are projected', async () => {
		declare();
		const { send, rows } = await start(realtime({ message: createMessage({
			platform: p => forward(p, (...args) => { p.publish('rows', 'created', raw('own')); return p.publish(...args); })
		}) }));
		await send('ctx');
		await send('publish');
		expect(await rows('rows', 4)).toEqual([shown('own'), shown(), shown('own'), shown()]);
	});

	it.each([
		['frozen', p => Object.freeze(forward(p, (...args) => p.publish(...args)))],
		['a proxy of the platform', p => { const own = forward(p, (...args) => p.publish(...args)); return new Proxy(p, { get: (_target, key) => (Object.hasOwn(own, key) ? own[key] : p[key]) }); }]
	])('may be %s', async (_name, seal) => {
		declare();
		const base = {};
		const { platform, send, rows } = await start(realtime({ message: createMessage({
			platform: p => { base.publish ??= p.publish; return seal(p); }
		}) }));
		await send('ctx');
		await send('publish');
		await send('topic');
		expect(await rows('rows', 3)).toEqual([shown(), shown(), shown()]);
		expect(platform.publish).toBe(base.publish);
	});

	it.each([
		['a method that cannot be replaced', p => Object.create(p, { publish: { value: (...args) => p.publish(...args) } })],
		['a getter that cannot be replaced', p => Object.create(p, { publish: { get: () => p.publish } })],
		['a frozen instance with private fields', p => {
			class Closed {
				#p = p;
				plain() { return this.#p; }
				get connections() { return this.#p.connections; }
			}
			for (const key in p) {
				if (typeof p[key] === 'function') Closed.prototype[key] = function (...args) { return this.plain()[key](...args); };
			}
			return Object.freeze(new Closed());
		}]
	])('may have %s', async (_name, wrap) => {
		declare();
		const wrapped = new WeakMap();
		const { send, rows } = await start(realtime({ message: createMessage({ platform: p => wrapped.get(p) ?? (wrapped.set(p, wrap(p)), wrapped.get(p)) }) }));
		for (const mode of ['ctx', 'ctxBatched', 'publish', 'batch', 'topic']) await send(mode);
		expect(await rows('rows', 5)).toEqual(Array(5).fill(shown()));
	});

	it('is left alone in an app without a policy', async () => {
		let publishOf;
		const wrap = p => { const own = Object.create(p); own.publish = publishOf = (...args) => p.publish(...args); return own; };
		let seen;
		const server = await createTestServer({ handler: { ...realtime({ message: createMessage({ platform: wrap }) }) } });
		servers.push(server);
		__register('projection/look', live.public(({ platform }) => { seen = platform.publish; }));
		const ws = new WebSocket(server.wsUrl);
		sockets.push(ws);
		await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
		ws.send(JSON.stringify({ rpc: 'projection/look', id: '1', args: [] }));
		await expect.poll(() => seen).toBeDefined();
		expect(seen).toBe(publishOf);
	});

	it('hands the handler the wrapper itself', async () => {
		class Counting {
			#count = 0;
			add(n) { this.#count += n; return this.#count; }
			get total() { return this.#count; }
		}
		let seen;
		declare();
		modes.members = ({ platform }) => {
			const first = platform.meter.add(2);
			platform.note = 'kept';
			seen = [first, platform.meter.total, platform.own(), platform.own.total, 'own' in platform, platform.note, wrapped.isPrototypeOf(platform)];
		};
		let wrapped;
		const { send } = await start(realtime({ message: createMessage({
			platform: p => wrapped ??= Object.assign(Object.create(p), { meter: new Counting(), own: Object.assign(function () { return typeof this.meter; }, { total: 7 }) })
		}) }));
		try { await send('members'); } finally { delete modes.members; }
		expect(seen).toEqual([2, 2, 'object', 7, true, 'kept', true]);
	});
});

describe('a platform the application changed itself', () => {
	it('publishes through a replaced publish without a second projection', async () => {
		declare();
		const { platform, send, rows } = await start();
		const original = platform.publish;
		const seen = [];
		platform.publish = (topic, event, data, options) => { seen.push(data); return original(topic, event, data, options); };
		const batched = platform.publishBatched;
		platform.publishBatched = (messages, options) => batched([...messages], options);
		await send('ctx');
		await send('ctxBatched');
		platform.publish('rows', 'updated', raw());
		expect(await rows('rows', 3)).toEqual([shown(), shown(), shown()]);
		expect(seen.at(-1)).toEqual(raw());
	});

	it('goes through a replaced publish that copied the members of the first', async () => {
		declare();
		const { platform, rows } = await start();
		const original = platform.publish;
		const seen = [];
		platform.publish = Object.assign((...args) => { seen.push(args[2]); return original(...args); }, original);
		for (const key of Object.getOwnPropertySymbols(original)) platform.publish[key] = original[key];
		publish('rows', 'updated', raw());
		expect(await rows('rows')).toEqual([shown()]);
		expect(seen).toEqual([shown()]);
	});

	it('redacts a row once behind a replaced publish', async () => {
		declare();
		const { platform, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { piiRedact: { fields: { email: 'hash' }, hashSalt: 'salt' } }));
		publish('open', 'updated', { id: '1', email: 'a@b.c' });
		const original = platform.publish;
		platform.publish = (...args) => original(...args);
		publish('open', 'updated', { id: '1', email: 'a@b.c' });
		const [first, second] = await rows('open', 2);
		expect(first.email).not.toContain('@');
		expect(second).toEqual(first);
	});

	it('knows a row for its own topic only', async () => {
		declare();
		const { platform, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { transform: ({ id, secret }) => ({ id, secret }) }));
		const original = platform.publish;
		platform.publish = () => false;
		publish('open', 'updated', raw());
		platform.publish = original;
		platform.publish('rows', 'updated', raw());
		expect(await rows('rows')).toEqual([shown()]);
	});

	it('takes the platform given to handleRpc', async () => {
		declare();
		const hooks = realtime();
		const seen = [];
		const { send, rows } = await start({ ...hooks, message(ws, ctx) {
			const own = Object.assign(Object.create(ctx.platform), {
				publish(topic, event, data, options) { seen.push(data); return ctx.platform.publish(topic, event, data, options); },
				publishBatched(messages, options) { for (const { data } of messages) seen.push(data); return ctx.platform.publishBatched(messages, options); }
			});
			if (!handleRpc(ws, ctx.data, own)) hooks.message(ws, ctx);
		} });
		await send('ctx');
		expect(await rows('rows')).toEqual([shown()]);
		expect(seen).toEqual([shown()]);
	});

	it('takes a bus wrapper given to handleRpc, which relays nothing raw', async () => {
		declare();
		const hooks = realtime(), relayed = [];
		let wrapped;
		const { send, rows } = await start({ ...hooks, message(ws, { data, platform }) {
			wrapped ??= Object.assign(Object.create(platform), {
				publish(topic, event, data, options) { relayed.push(data); return platform.publish(topic, event, data, options); },
				topic: name => ({ updated: (data, options) => wrapped.publish(name, 'updated', data, options) }),
				[Symbol.for('svelte-adapter-uws-extensions.wrapped-platform.v1')]: platform
			});
			handleRpc(ws, data, wrapped);
		} });
		await send('ctx');
		await send('publish');
		await send('topic');
		expect(await rows('rows', 3)).toEqual([shown(), shown(), shown()]);
		expect(relayed).toEqual([shown(), shown()]);
	});

	it.each([
		['in order', (publish, list) => { for (const row of list) publish(row); }],
		['with a row of its own between them', (publish, list) => { publish(list[0]); publish(raw('own')); publish(list[1]); publish(list[2]); }],
		['with a row of its own at the end', (publish, list) => { for (const row of [...list, raw('own')]) publish(row); }],
		['as copies', (publish, list) => { for (const row of list) publish({ ...row }); }],
		['through its own publish', (_publish, list, platform) => { for (const row of list) platform.publish('rows', 'updated', row); }]
	])('knows each row of a batch once when batch was replaced and passes them on %s', async (_name, pass) => {
		declare();
		const { platform, send, rows } = await start();
		const { publish: original } = platform;
		platform.publish = (...args) => original(...args);
		platform.batch = messages => { pass(row => original('rows', 'updated', row), messages.map(({ data }) => data), platform); return messages.map(() => true); };
		// The first and the last are equal.
		modes.three = ctx => ctx.batch(['1', '2', '1'].map(id => ({ topic: 'rows', event: 'updated', data: raw(id) })));
		try { await send('three'); } finally { delete modes.three; }
		const seen = () => rows('rows', 3).then(list => list.filter(({ id }) => id !== 'own'));
		expect(await seen()).toEqual([shown('1'), shown('2'), shown('1')]);
		platform.publish('rows', 'updated', shown('1'));
		platform.publish('rows', 'updated', shown('2'));
		await expect.poll(async () => (await seen()).length, { interval: 5 }).toBe(5);
		expect((await seen()).slice(3)).toEqual([{ id: '1', passes: 2 }, { id: '2', passes: 2 }]);
	});

	it('knows equal values that were kept back as often as they were', async () => {
		declare();
		const { platform, call, rows } = await start();
		const original = platform.publish, projected = [];
		let kept = [];
		__register('projection/count', live.stream('count', () => [], { transform: n => { projected.push(n); return n + 1; } }));
		__register('projection/counts', live.public(ctx => { ctx.batch([5, 5].map(data => ({ topic: 'count', event: 'set', data }))); }));
		platform.batch = messages => { kept = messages; return messages.map(() => true); };
		expect(await call('projection/counts')).toMatchObject({ ok: true });
		expect(kept.map(({ data }) => data)).toEqual([6, 6]);
		projected.length = 0;
		for (const { data } of kept) original('count', 'set', data);
		expect(projected).toEqual([]);
		original('count', 'set', 6);
		expect(projected).toEqual([6]);
		// Of two equal rows, one goes out as a copy and one later.
		__register('projection/equal', live.public(ctx => { ctx.batch([raw(), raw()].map(data => ({ topic: 'rows', event: 'updated', data }))); }));
		platform.batch = messages => { original('rows', 'updated', { ...messages[0].data }); return messages.map(() => true); };
		expect(await call('projection/equal')).toMatchObject({ ok: true });
		original('rows', 'updated', shown());
		original('rows', 'updated', shown());
		expect(await rows('rows', 3)).toEqual([shown(), shown(), { id: '1', passes: 2 }]);
	});

	it.each(['publish', 'batch', 'publishBatched'])('projects a row again that onCommit changed while a replaced %s runs', async method => {
		declare();
		const { platform, call, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { transform: row => { delete row.secret; return row; } }));
		const { publish: original, [method]: replaced } = platform;
		platform[method] = (...args) => replaced(...args);
		const row = raw();
		let commits = 0;
		const options = { onCommit() {
			if (commits++) return;
			row.secret = 'again';
			original('open', 'updated', row);
		} };
		__register('projection/commit', live.public(ctx => {
			if (method === 'publish') publish('open', 'updated', row, options);
			else ctx[method]([{ topic: 'open', event: 'updated', data: row, options }]);
		}));
		expect(await call('projection/commit')).toMatchObject({ ok: true });
		expect(await rows('open', 2)).toEqual([{ id: '1' }, { id: '1' }]);
		expect(commits).toBe(1);
	});

	it('reads the content of a row only where a kept one could match', async () => {
		declare();
		const { platform } = await start();
		let reads = 0, time = 1000;
		const row = { toJSON() { reads++; return { id: '9' }; }, id: '9' };
		const count = topic => { reads = 0; platform.publish(topic, 'updated', row); return reads; };
		__register('projection/shown', live.stream('shown', () => [], { transform: value => value }));
		vi.spyOn(performance, 'now').mockImplementation(() => time);
		const before = [count('plain'), count('shown')];
		const { publish: original } = platform;
		platform.publish = () => true;
		publish('rows', 'updated', raw());
		platform.publish = original;
		expect([count('plain'), count('shown')]).toEqual([before[0], before[1] + 1]);
		time += 10_001;
		expect([count('plain'), count('shown')]).toEqual(before);
	});

	it('projects a row its wrapper sends on another topic too', async () => {
		declare();
		const { platform, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { transform: ({ id, secret }) => ({ id, secret }) }));
		const original = platform.publish;
		platform.publish = (topic, event, data, options) => { original('rows', event, data); return original(topic, event, data, options); };
		publish('open', 'updated', raw());
		expect(await rows('open')).toEqual([raw()]);
		expect(await rows('rows')).toEqual([shown()]);
	});

	it('projects a row that was changed after a replaced publish kept it back', async () => {
		declare();
		const { platform, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { transform: row => { delete row.secret; return row; } }));
		const original = platform.publish;
		let kept = 0;
		platform.publish = (...args) => kept++ === 0 ? false : original(...args);
		const row = raw();
		publish('open', 'updated', row);
		row.secret = 'again';
		platform.publish('open', 'updated', row);
		expect(await rows('open')).toEqual([{ id: '1' }]);
	});

	it.each([['text', row => 'x' + (row.id ?? row)], ['a number', row => (row.id ? 1 : row + 1)]])('recognizes %s its transform returned, once', async (_name, transform) => {
		declare();
		const { platform, rows } = await start();
		__register('projection/open', live.stream('open', () => [], { transform }));
		const original = platform.publish;
		platform.publish = (...args) => original(...args);
		publish('open', 'set', raw());
		const once = transform(raw());
		platform.publish('open', 'set', once);
		expect(await rows('open', 2)).toEqual([once, transform(once)]);
	});

	it('forgets the oldest rows a replaced publish keeps back', async () => {
		declare();
		const { platform } = await start();
		const original = platform.publish;
		const held = [], projected = [];
		platform.publish = (...args) => { held.push(args); return true; };
		__register('projection/large', live.stream('large', () => [], { transform: row => { projected.push(row.id); return { ...row }; } }));
		// Publishes rows of these sizes, passes them on later and says which were projected again.
		const again = (...list) => {
			for (const [id, size] of list) publish('large', 'updated', { id, pad: 'x'.repeat(size) });
			projected.length = 0;
			for (const args of held.splice(0)) original(...args);
			return projected.splice(0);
		};
		expect(again(['1', 2_100_000], ['2', 2_100_000])).toEqual(['1']);
		expect(again(['3', 1_200_000], ['3', 1_200_000], ['3', 1_200_000], ['4', 1_200_000])).toEqual([]);
		// One that is larger than the whole room is not kept, and pushes nothing out.
		expect(again(['5', 10], ['6', 4_100_000])).toEqual(['6']);
	});

	it('forgets a row a replaced publish kept back for more than ten seconds', async () => {
		declare();
		const { platform, rows } = await start();
		const original = platform.publish;
		const held = [];
		platform.publish = (...args) => { held.push(args); return true; };
		let time = 1000;
		vi.spyOn(performance, 'now').mockImplementation(() => time);
		for (const id of ['1', '2', '3']) publish('rows', 'updated', raw(id));
		time += 9_999;
		original(...held[0]);
		time += 2;
		original(...held[1]);
		expect((await rows('rows', 2)).map(({ id, passes }) => id + ':' + passes)).toEqual(['1:1', '2:2']);
		publish('rows', 'updated', raw('4'));
		time -= 5_000;
		original(...held[2]);
		expect((await rows('rows', 3)).at(-1)).toEqual({ id: '3', passes: 2 });
	});

	it.each([
		['in order', list => list],
		['reversed', list => [...list].reverse()],
		['as copies', list => list.map(entry => ({ ...entry, data: entry.data && { ...entry.data } }))],
		['as stand-ins with a toJSON()', list => list.map(entry => ({ ...entry, data: entry.data && { toJSON: () => entry.data } }))],
		['twice', list => [...list, ...list]],
		['the second half later', (list, later) => { later(list.slice(450)); return list.slice(0, 450); }, 200]
	])('knows the rows of a large batch that a wrapper passes on %s', async (_name, order, size = 5_000) => {
		declare();
		let projected = 0;
		__register('projection/large', live.stream('large', () => [], { transform: ({ id }) => { projected++; return { id, pad: 'x'.repeat(size) }; } }));
		// Two equal rows and one without data, together more text than is kept for later.
		const list = [...Array(900).keys(), 7].map(id => ({ topic: 'large', event: 'updated', data: { id } }));
		list.splice(3, 0, { topic: 'large', event: 'cleared', data: null });
		__register('projection/list', live.public(ctx => { ctx.batch(list); }));
		let waiting;
		const { call } = await start(realtime({ message: createMessage({ platform: p => Object.assign(Object.create(p), {
			batch: messages => p.batch(order(messages, rest => { waiting = new Promise(resolve => setTimeout(resolve, 5)).then(() => p.batch(rest)); }))
		}) }) }));
		await call('projection/list');
		await waiting;
		expect(projected).toBe(901);
	});
});

describe('a bus and a NOTIFY bridge', () => {
	it('relays a row of the platform once projected', async () => {
		declare();
		const relayed = [];
		const bus = { wrap: p => Object.assign(Object.create(p), {
			publish(topic, event, data, options) { relayed.push(data); return p.publish(topic, event, data, options); },
			publishBatched(messages, options) { for (const { data } of messages) relayed.push(data); return p.publishBatched(messages, options); }
		}) };
		const { send, rows } = await start(realtime({ bus }));
		for (const mode of Object.keys(modes)) await send(mode);
		expect(await rows('rows', 8)).toEqual(Array(8).fill(shown()));
		expect(relayed).toEqual(Array(8).fill(shown()));
	});

	it('projects the fields of a row that a bus passes on as a stand-in', async () => {
		declare();
		const hooks = realtime();
		__register('projection/open', live.stream('open', () => [], { transform: row => (row.hidden ? { id: row.id } : row) }));
		const { platform, rows } = await start(hooks);
		const row = { id: '1', hidden: true, secret: 'raw' };
		platform.publish('open', 'updated', { toJSON: () => row });
		platform.publish('open', 'updated', { id: '2', toJSON: () => row });
		expect(await rows('open', 2)).toEqual([{ id: '1' }, row]);
	});

	it('does not let a row out that a delivered notification showed before', async () => {
		declare();
		const { platform, rows } = await start();
		const hidden = new Set();
		__register('projection/open', live.stream('open', () => [], { transform: ({ id, name }) => (hidden.has(id) ? { id } : { id, name }) }));
		const row = { id: '1', name: 'Ada' };
		platform.deliverReceived('open', 'updated', platform[NOTIFY]('open', { ...row }).data);
		hidden.add('1');
		platform.publish('open', 'updated', { ...row });
		expect(await rows('open', 2)).toEqual([row, { id: '1' }]);
	});

	it('knows a notified row that a wrapper passes on later', async () => {
		declare();
		const { platform, rows } = await start();
		const first = platform[NOTIFY]('rows', raw('1')).data, second = platform[NOTIFY]('rows', raw('2')).data;
		await new Promise(resolve => setTimeout(resolve, 5));
		platform.publish('rows', 'updated', second);
		platform.publish('rows', 'updated', { ...first });
		// Each of them once, also when the bridge got no other row since.
		platform.publish('rows', 'updated', { ...first });
		platform.publish('rows', 'updated', second);
		const third = platform[NOTIFY]('rows', raw('3')).data;
		await new Promise(resolve => setTimeout(resolve, 5));
		platform.publish('rows', 'updated', third);
		platform.publish('rows', 'updated', third);
		expect(await rows('rows', 6)).toEqual([shown('2'), shown('1'), { id: '1', passes: 2 }, { id: '2', passes: 2 }, shown('3'), { id: '3', passes: 2 }]);
	});

	it('publishes a notified row without a second projection, and only that one', async () => {
		declare();
		const { platform, rows } = await start();
		const { data } = platform[NOTIFY]('rows', raw());
		expect(data).toEqual(shown());
		platform.publish('rows', 'updated', data);
		platform.publish('rows', 'updated', raw('2'));
		// The bridge of mode `all` delivers instead. That lets no other row through.
		const other = platform[NOTIFY]('rows', raw('3'));
		platform.deliverReceived('rows', 'updated', other.data);
		other.data.secret = 'raw';
		platform.publish('rows', 'updated', other.data);
		platform.publish('rows', 'updated', raw('3'));
		expect(await rows('rows', 5)).toEqual([shown(), shown('2'), shown('3'), { id: '3', passes: 2 }, shown('3')]);
	});
});
