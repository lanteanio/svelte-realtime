import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { live, LiveError, publish, realtime, __register, __registerDerived, _activateDerived, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __rpc, __stream } from '../src/client.js';
import { mergeEvents } from '../src/shared/merge.js';
import { ReloadEvents } from '../src/server/reload-events.js';
import { _derivedBySource, _watchedTopics } from '../src/server/state.js';

const RECEIVED_COALESCED = Symbol.for('svelte-realtime.received-coalesced.v1');
const triggers = ['invalidateOn', 'staleAfterMs'];
const poll = read => expect.poll(read, { timeout: 5000, interval: 5 });
const row = (id, text = 'old') => ({ id, text });

let server, conn, stream, topic, seq = 0;
const stops = [];

beforeAll(async () => {
	_resetLifecycle();
	const hooks = realtime();
	server = await createTestServer({ handler: { ...hooks, init(context) {
		const { platform } = context;
		const deliver = platform.deliverReceived.bind(platform);
		platform.deliverReceivedBatch ??= (batch, options) => batch.map(m => deliver(m.topic, m.event, m.data, options));
		return hooks.init(context);
	} } });
	conn = connect({ url: server.wsUrl });
});

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	stream?.detach();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
});

/**
 * A stream whose loader reads its rows first and answers when it is told to.
 * `during[n]` runs after the read of reload n.
 */
async function open(trigger, read, options = {}, during = [], wrap = loader => loader) {
	topic = 'reload-' + ++seq;
	const refreshed = [];
	const state = { loads: 0, refreshed };
	const path = 'reload/' + topic;
	__register(path, live.public(live.stream(topic, wrap(async ctx => {
		if (!ctx.rerun) return read();
		const run = state.loads++;
		const result = read();
		await during[run]?.();
		await new Promise(resolve => setTimeout(resolve, 5));
		return result;
	}), { [trigger]: trigger === 'invalidateOn' ? topic + ':import' : 60, ...options })));
	stream = __stream(path, { merge: options.merge ?? 'crud' });
	await stream.attach();
	// The test's own listener keeps the list as it was sent.
	stops.push(conn.on(topic).subscribe(frame => { if (frame?.event === 'refreshed') refreshed.push(structuredClone(frame.data)); }));
	if (trigger === 'invalidateOn') publish(topic + ':import', 'done', {});
	await poll(() => refreshed.length).toBeGreaterThan(0);
	return state;
}

it.each(triggers)('shows a row that is created, changed or deleted while the loader of %s runs', async trigger => {
	const db = new Map([1, 2, 3].map(id => [id, row(id)]));
	const state = await open(trigger, () => [...db.values()], {}, [() => {
		db.set(4, row(4));
		publish(topic, 'created', row(4));
		db.set(2, row(2, 'new'));
		publish(topic, 'updated', row(2, 'new'));
		db.delete(1);
		publish(topic, 'deleted', { id: 1 });
	}]);
	expect(state.refreshed).toEqual([[row(2, 'new'), row(3), row(4)]]);
	expect(stream.current).toEqual(state.refreshed[0]);
	expect(state.loads).toBe(2);
	expect(_watchedTopics.has(topic)).toBe(false);
});

it.each(triggers)('reloads with %s on a topic that never rests, with two runs of the loader', async trigger => {
	const db = new Map([1, 2, 3].map(id => [id, row(id)]));
	const write = id => () => {
		db.set(id, row(id));
		publish(topic, 'created', row(id));
		db.set(1, row(1, 'by ' + id));
		publish(topic, 'updated', row(1, 'by ' + id));
		db.delete(id - 8);
		publish(topic, 'deleted', { id: id - 8 });
	};
	const state = await open(trigger, () => [...db.values()], {}, [write(10), write(11)]);
	expect(state.refreshed).toEqual([[row(1, 'by 11'), row(10), row(11)]]);
	expect(stream.current).toEqual(state.refreshed[0]);
	expect(state.loads).toBe(2);
});

it.each([
	['another server', () => server.platform.deliverReceived(topic, 'created', row(2), { seq: false })],
	['a batch of another server', () => server.platform.deliverReceivedBatch([{ topic, event: 'created', data: row(2) }], { seq: false })],
	['a coalesced value of another server', () => server.platform[RECEIVED_COALESCED](topic, 'created', row(2))],
	['platform.publishBatched', () => server.platform.publishBatched([{ topic, event: 'created', data: row(2) }])],
	['platform.batch', () => server.platform.batch([{ topic, event: 'created', data: row(2) }])]
])('keeps the row of %s', async (_name, send) => {
	const state = await open('invalidateOn', () => [row(1)], {}, [send, send]);
	expect(state.refreshed).toEqual([[row(1), row(2)]]);
});

it('does not run the loader again for what the same handler has published', async () => {
	const db = [row(1)];
	__register('reload/write', live(ctx => {
		db.push(row(2));
		ctx.publish(topic, 'created', row(2));
		ctx.publish(topic + ':changed', 'done', {});
		db.push(row(3));
		ctx.publish(topic, 'created', row(3));
	}));
	const state = await open('invalidateOn', () => db.slice(), { invalidateOn: ['reload-*:changed', 'reload-*:import'] });
	expect(state.loads).toBe(1);
	await __rpc('reload/write')();
	await poll(() => state.refreshed.length).toBe(2);
	expect(state.refreshed[1]).toEqual([row(1), row(2), row(3)]);
	expect(state.loads).toBe(2);
});

it('leaves the second run to a reload that is due anyway', async () => {
	const db = [row(1)];
	// A loader cannot ask for its own reload.
	const outside = AsyncResource.bind(send => send());
	const state = await open('invalidateOn', () => db.slice(), {}, [() => {
		db.push(row(2));
		publish(topic, 'created', row(2));
		outside(() => publish(topic + ':import', 'done', {}));
	}]);
	await poll(() => state.refreshed.length).toBe(2);
	expect(state.refreshed).toEqual([[row(1), row(2)], [row(1), row(2)]]);
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(state.loads).toBe(2);
});

it('puts the events on the first result when the second run fails', async () => {
	const errors = [];
	const state = await open('invalidateOn', () => [row(1)], { onError: err => errors.push(err.message) }, [
		() => publish(topic, 'created', row(2)),
		() => {
			publish(topic, 'created', row(3));
			throw new LiveError('CONFLICT', 'no');
		}
	]);
	expect(state.refreshed).toEqual([[row(1), row(2), row(3)]]);
	expect(errors).toEqual(['no']);
	expect(state.loads).toBe(2);
});

it('puts the events on the first result when a breaker holds back the second run', async () => {
	let isOpen = false;
	const state = await open('invalidateOn', () => [row(1)], {}, [
		() => {
			publish(topic, 'created', row(2));
			isOpen = true;
		}
	], loader => live.breaker({ breaker: { isOpen: () => isOpen }, fallback: [] }, loader));
	expect(state.refreshed).toEqual([[row(1), row(2)]]);
	expect(state.loads).toBe(1);
});

it('keeps the place in the list and the projection of a paginated stream', async () => {
	const busy = () => publish(topic, 'created', { id: 3, text: 'new', secret: 'private' });
	const state = await open('invalidateOn', () => ({ data: [{ ...row(1), secret: 'private' }], hasMore: true, cursor: 1 }), {
		transform: ({ secret, ...rest }) => rest
	}, [busy, busy]);
	expect(state.refreshed).toEqual([{ data: [row(1), row(3, 'new')], hasMore: true, cursor: 1 }]);
});

it('does not replace a list that another server has reloaded during the staleness reload', async () => {
	const state = await open('staleAfterMs', () => [row(1)], { staleAfterMs: 50 }, [
		() => server.platform.deliverReceived(topic, 'refreshed', [row(1), row(2)], { seq: false })
	]);
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(state.refreshed).toEqual([[row(1), row(2)]]);
	expect(state.loads).toBe(1);
});

it('runs the loader again when the application has replaced the list during a reload', async () => {
	let db = [row(1)];
	const state = await open('invalidateOn', () => db, {}, [() => {
		db = [row(2)];
		publish(topic, 'refreshed', db);
	}]);
	await poll(() => state.refreshed.length).toBe(2);
	expect(state.refreshed[1]).toEqual([row(2)]);
	expect(state.loads).toBe(2);
});

it('keeps the newest 1,024 events of the second run', async () => {
	const many = from => () => { for (let i = 0; i < 1100; i++) publish(topic, 'created', { id: from + i }); };
	const state = await open('invalidateOn', () => [], {}, [many(0), many(5000)]);
	expect(state.refreshed[0]).toHaveLength(1024);
	expect(state.refreshed[0].at(-1)).toEqual({ id: 6099 });
});

it('notices an event that is too large to keep', async () => {
	const db = [row(1)];
	const state = await open('invalidateOn', () => db.slice(), {}, [() => {
		db.push(row(2));
		// Larger than one frame may be, so it only comes from another server.
		publish(topic, 'created', row(2, 'x'.repeat(4.2 * 1024 * 1024)));
	}]);
	expect(state.refreshed).toEqual([[row(1), row(2)]]);
	expect(state.loads).toBe(2);
});

it('keeps at most 4 MiB of events', () => {
	const events = new ReloadEvents('reload-size');
	const text = 'x'.repeat(1024 * 1024);
	for (let id = 1; id <= 6; id++) events.add('created', JSON.stringify(row(id, text)));
	expect(events.putOn([], { merge: 'crud' }).map(entry => entry.id)).toEqual([4, 5, 6]);
	events.end(() => {});
});

it('knows after a failed second run that the list was replaced during the first', () => {
	const events = new ReloadEvents('reload-replaced');
	events.add('refreshed', '[]');
	const putBack = events.restart();
	expect(events.replaced).toBe(false);
	putBack();
	expect(events.replaced).toBe(true);
	events.end(() => {});
});

it.each([
	['crud', 'id', ['typing', 'set', 'join', 'leave', 'update', 'remove']],
	['presence', 'key', ['typing', 'created', 'updated', 'deleted', 'remove']],
	['cursor', 'key', ['typing', 'created', 'updated', 'deleted', 'join', 'leave']]
])('leaves the rows of a %s stream alone for an event that a client ignores', async (merge, field, names) => {
	const rows = [{ [field]: 1, text: 'one' }, { [field]: 2, text: 'two' }];
	const send = () => { for (const name of names) publish(topic, name, { [field]: 2, who: 'somebody' }); };
	// The first run also has a change of its own, so that there is a second one.
	const change = () => publish(topic, merge === 'crud' ? 'updated' : 'update', { [field]: 1, text: 'one' });
	const state = await open('invalidateOn', () => rows, { merge }, [() => { send(); change(); }, send]);
	expect(state.loads).toBe(2);
	expect(state.refreshed).toEqual([rows]);
	send();
	publish(topic + ':import', 'done', {});
	await poll(() => state.refreshed.length).toBe(2);
	expect(stream.current).toEqual(rows);
});

it('runs the loader once when only events arrive that a client ignores', async () => {
	const state = await open('invalidateOn', () => [row(1)], {}, [() => publish(topic, 'typing', { id: 1 })]);
	expect(state.refreshed).toEqual([[row(1)]]);
	expect(state.loads).toBe(1);
});

it('goes on watching the topic when its last other watcher stops during a reload', async () => {
	const path = 'reload/count-' + ++seq;
	let count;
	const derived = live.public(live.derived(source => [source], () => 1, { merge: 'set' }));
	__register(path, derived);
	__registerDerived(path, derived);
	_activateDerived(server.platform);
	const during = async () => {
		if (!count) return;
		count.detach();
		count = null;
		await poll(() => stopped()).toBe(true);
		publish(topic, 'created', row(2));
	};
	const stopped = () => _derivedBySource.get(topic) === undefined;
	const db = [row(1)];
	const state = await open('invalidateOn', () => db, {}, [undefined, during, during]);
	count = __stream(path, { merge: 'set' }, true)(topic);
	await count.attach();
	expect(stopped()).toBe(false);
	publish(topic + ':import', 'done', {});
	await poll(() => state.refreshed.length).toBe(2);
	expect(state.loads).toBe(3);
	expect(_watchedTopics.has(topic)).toBe(false);
});

// The rows that the server sends have to be the ones a client makes of the same events.
it.each([
	['crud', {}],
	['crud', { prepend: true }],
	['crud', { rowVersion: 'v' }],
	['latest', { max: 8 }],
	['set', {}],
	['presence', {}],
	['cursor', {}]
])('merges events of a %s stream like a client, with %j', async (merge, options) => {
	let state = 7;
	const random = n => (state = (state * 48271) % 2147483647) % n;
	const field = merge === 'crud' ? 'id' : 'key';
	const names = { crud: ['created', 'updated', 'deleted'], presence: ['join', 'update', 'leave', 'join', 'update', 'set'], cursor: ['update', 'remove', 'update', 'set'], latest: ['push'], set: ['set'] }[merge].concat('typing');
	const open = async name => {
		__register(name, live.public(live.stream(name, () => [], { merge, key: 'id', ...options })));
		const store = __stream(name, { merge });
		await store.attach();
		stops.push(() => store.detach());
		return store;
	};
	const [one, two] = [await open(`merge/a-${++seq}`), await open(`merge/b-${seq}`)];
	const item = () => ({ [field]: random(12), v: random(30), ['f' + random(3)]: random(100) });
	const list = () => [...new Map(Array.from({ length: random(7) }, item).map(entry => [entry[field], entry])).values()];
	const sorted = value => merge === 'presence' || merge === 'cursor' ? value.toSorted((a, b) => a.key - b.key) : value;
	for (let round = 0; round < 60; round++) {
		const base = list();
		const events = Array.from({ length: random(12) }, (_, n) => {
			const event = names[random(names.length)];
			return { event, data: event === 'set' ? list() : merge === 'latest' ? { n, round } : item() };
		});
		publish(one.__streamPath, 'refreshed', base);
		for (const { event, data } of events) publish(one.__streamPath, event, data);
		publish(two.__streamPath, 'refreshed', mergeEvents(base, events.map(({ event, data }) => ({ event, json: JSON.stringify(data) })), { merge, key: 'id', ...options }));
		const done = { [field]: 'done' };
		const last = { crud: 'created', presence: 'join', cursor: 'update', latest: 'push', set: 'set' }[merge];
		for (const store of [one, two]) publish(store.__streamPath, last, merge === 'set' ? { ...done, base } : { ...done, round });
		if (merge === 'set') break;
		await poll(() => [one, two].every(store => store.current.some(entry => entry[field] === 'done' && entry.round === round))).toBe(true);
		expect(sorted(two.current)).toEqual(sorted(one.current));
	}
});

it('lists an event of a latest stream once when the loader has read it', () => {
	const events = ['a', 'b', 'b'].map(text => ({ event: 'push', json: JSON.stringify({ text }) }));
	expect(mergeEvents([{ text: 'x' }, { text: 'b' }], events, { merge: 'latest' })).toEqual(['x', 'b', 'a', 'b'].map(text => ({ text })));
	// A database returns the fields in an order of its own, and a Date object.
	const sent = { event: 'push', json: '{"at":"2026-01-02T00:00:00.000Z","user":{"name":"a","id":1},"tags":["b","a"]}' };
	const read = { tags: ['b', 'a'], user: { id: 1, name: 'a' }, at: new Date('2026-01-02') };
	expect(mergeEvents([read], [sent], { merge: 'latest' })).toEqual([read]);
	expect(mergeEvents([{ ...read, tags: ['a', 'b'] }], [sent], { merge: 'latest' })).toHaveLength(2);
});
