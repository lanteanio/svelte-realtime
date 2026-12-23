// Connections resuming in the same turn need independent delivery decisions
// and commit hooks in each publisher's async context.

import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, publish, realtime, __register, __registerEffect, _resetLifecycle } from '../src/server.js';
import { _buildPersistedCtx, _flushWaiting, _getCtxHelpers } from '../src/server/ctx.js';
import { _debounces, _throttles } from '../src/server/publish-helpers.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _setBus } from '../src/server/bus.js';

let server;
let users = [];
const sockets = [];
let seq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

async function connect(user) {
	users.push(user);
	const ws = new WebSocket(server.wsUrl);
	const frames = [];
	const calls = new Map();
	ws.addEventListener('message', (event) => {
		if (typeof event.data !== 'string') return;
		const frame = JSON.parse(event.data);
		for (const item of frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame]) {
			frames.push(item);
			if (item.topic === '__rpc' && calls.has(item.event)) {
				calls.get(item.event)(item.data);
				calls.delete(item.event);
			}
		}
	});
	sockets.push(ws);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	return {
		frames,
		rpc(path, args = [], extra = {}) {
			const id = 'pti-' + (++seq);
			return new Promise((resolve) => {
				calls.set(id, resolve);
				ws.send(JSON.stringify({ rpc: path, id, args, ...extra }));
			});
		}
	};
}

/** Handlers started through `enter` wait until `count` of them are in, then all resume in one tick. */
function barrier(count) {
	let open;
	let waiting = 0;
	const gate = new Promise((r) => (open = r));
	return () => {
		if (++waiting === count) setTimeout(open, 5);
		return gate;
	};
}

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = null;
	users = [];
	_resetTenantResolver();
	_setBus(null);
	_resetLifecycle?.();
});

describe('publishes of connections that resume in the same tick', () => {
	it('delivers one tenant\'s event while another tenant is over its egress ceiling', async () => {
		const enter = barrier(2);
		__register('iso/feed', live.stream('feed', async () => [], { merge: 'crud', key: 'id' }));
		__register('iso/flood', live(async (ctx) => {
			for (let i = 0; i < 4; i++) { ctx.publish('feed', 'created', { id: 'flood-' + i }); await null; }
			await sleep(5);
			return true;
		}));
		__register('iso/post', live(async (ctx) => {
			await enter();
			ctx.publish('feed', 'created', { id: ctx.user.id });
			return true;
		}));
		const hooks = realtime({ tenant: (user) => user.org });
		server = await createTestServer({
			egress: { windowMs: 60_000, tenant: { messages: 4 } },
			handler: {
				...hooks,
				upgrade: () => users.shift() ?? {},
				egressTenantOf: (topic) => (topic.startsWith('@t/') ? topic.slice(3, topic.indexOf('/', 3)) : null)
			}
		});
		const acme = await connect({ id: 'alice', org: 'acme' });
		const globex = await connect({ id: 'bob', org: 'globex' });
		await acme.rpc('iso/feed', [], { stream: true });
		await globex.rpc('iso/feed', [], { stream: true });

		// acme uses up its own ceiling.
		await acme.rpc('iso/flood');
		expect(acme.frames.filter((f) => f.topic === '@t/acme/feed' && f.event === 'created')).toHaveLength(4);

		await Promise.all([acme.rpc('iso/post'), globex.rpc('iso/post')]);
		await sleep(50);
		expect(acme.frames.filter((f) => f.data?.id === 'alice')).toHaveLength(0);
		expect(globex.frames.filter((f) => f.data?.id === 'bob')).toHaveLength(1);
	});

	it('delivers an event on one topic while another connection\'s topic is over its egress ceiling', async () => {
		const enter = barrier(2);
		__register('iso/room', live.stream((ctx, id) => 'room:' + id, async () => [], { merge: 'crud', key: 'id' }));
		__register('iso/flood-room', live(async (ctx, id) => {
			for (let i = 0; i < 4; i++) { ctx.publish('room:' + id, 'created', { id: 'flood-' + i }); await null; }
			await sleep(5);
			return true;
		}));
		__register('iso/post-room', live(async (ctx, id) => {
			await enter();
			ctx.publish('room:' + id, 'created', { id: ctx.user.id });
			return true;
		}));
		const hooks = realtime();
		server = await createTestServer({
			egress: { windowMs: 60_000, topic: { messages: 4 } },
			handler: { ...hooks, upgrade: () => users.shift() ?? {} }
		});
		const alice = await connect({ id: 'alice' });
		const bob = await connect({ id: 'bob' });
		await alice.rpc('iso/room', ['loud'], { stream: true });
		await bob.rpc('iso/room', ['quiet'], { stream: true });
		await alice.rpc('iso/flood-room', ['loud']);
		await Promise.all([alice.rpc('iso/post-room', ['loud']), bob.rpc('iso/post-room', ['quiet'])]);
		await sleep(50);
		expect(bob.frames.filter((f) => f.data?.id === 'bob')).toHaveLength(1);
	});

	it.each([
		['publish', 'list'], ['_publishWire', 'batched'], ['tenant', 'sharedList'], ['shared', 'sharedBatch']
	])('sends detached %s events before another socket\'s %s, each in its own scope', async (surface, flush) => {
		const enter = barrier(2);
		const scope = new AsyncLocalStorage();
		const seen = [];
		let first, second, immediate;
		__register('iso/mixed', live(async ctx => {
			const { publish, _publishWire, shared, tenant, batch, publishBatched } = ctx;
			const send = { publish, _publishWire, tenant: tenant('target').publish, shared: shared.publish }[surface];
			const user = ctx.user.id;
			await enter();
			if (!first) {
				first = user;
				for (const i of [1, 2]) {
					send('audit', 'created', i, { onCommit() { seen.push([i, scope.getStore()]); } });
				}
			} else {
				second = user;
				send('audit', 'created', 3, { onCommit() { seen.push([3, scope.getStore()]); } });
				const list = [{ topic: 'other', event: 'created', data: user }];
				const write = { list: batch, batched: publishBatched, sharedList: shared.batch, sharedBatch: shared.publishBatched }[flush];
				write(list);
				immediate = seen.slice();
			}
			return user;
		}));
		const hooks = realtime({ tenant: user => user.org });
		server = await createTestServer({ handler: {
			...hooks,
			upgrade: () => users.shift() ?? {},
			message: (ws, ctx) => scope.run(ws.getUserData().id, () => hooks.message(ws, ctx))
		} });
		const a = await connect({ id: 'alice', org: 'acme' });
		const b = await connect({ id: 'bob', org: 'globex' });
		const replies = await Promise.all([a.rpc('iso/mixed'), b.rpc('iso/mixed')]);
		expect(replies.map(r => r.data)).toEqual(['alice', 'bob']);
		expect(immediate).toEqual([[1, first], [2, first], [3, second]]);
		expect(seen).toEqual(immediate);
	});

	it('runs an effect in the scope of the publisher when another socket sends first', async () => {
		const enter = barrier(2);
		const scope = new AsyncLocalStorage();
		const seen = [];
		__register('iso/order', live(async (ctx) => {
			await enter();
			if (ctx.user.id === 'alice') ctx.publish('orders', 'created', { by: 'alice' });
			else ctx.batch([{ topic: 'other', event: 'created', data: 1 }]);
			return true;
		}));
		__registerEffect('iso/effect', live.effect(['orders'], (_event, data) => { seen.push([data.by, scope.getStore()]); }));
		const hooks = realtime();
		server = await createTestServer({ handler: {
			...hooks,
			upgrade: () => users.shift() ?? {},
			message: (ws, ctx) => scope.run(ws.getUserData().id, () => hooks.message(ws, ctx))
		} });
		const alice = await connect({ id: 'alice' });
		const bob = await connect({ id: 'bob' });
		const first = alice.rpc('iso/order');
		await sleep(20);
		await Promise.all([first, bob.rpc('iso/order')]);
		await until(() => seen.length === 1, 'the effect');
		expect(seen).toEqual([['alice', 'alice']]);
	});

	it('relays an event in the scope of the publisher when another socket sends first', async () => {
		const enter = barrier(2);
		const scope = new AsyncLocalStorage();
		const seen = [];
		__register('iso/relay', live(async (ctx) => {
			await enter();
			if (ctx.user.id === 'alice') ctx.publish('relayed', 'created', { by: 'alice' });
			else ctx.batch([{ topic: 'other', event: 'created', data: 1 }]);
			return true;
		}));
		const wrapped = new WeakMap();
		const hooks = realtime({ bus: { wrap(platform) {
			if (!wrapped.has(platform)) wrapped.set(platform, Object.assign(Object.create(platform), {
				publishBatched(events, options) {
					for (const e of events) if (e.topic === 'relayed') seen.push([e.data.by, scope.getStore()]);
					return platform.publishBatched(events, options);
				}
			}));
			return wrapped.get(platform);
		} } });
		server = await createTestServer({ handler: {
			...hooks,
			upgrade: () => users.shift() ?? {},
			message: (ws, ctx) => scope.run(ws.getUserData().id, () => hooks.message(ws, ctx))
		} });
		const alice = await connect({ id: 'alice' });
		const bob = await connect({ id: 'bob' });
		const first = alice.rpc('iso/relay');
		await sleep(20);
		await Promise.all([first, bob.rpc('iso/relay')]);
		expect(seen).toEqual([['alice', 'alice']]);
	});

	it('delivers events on one topic in the order of the calls', async () => {
		const enter = barrier(3);
		let count = 0;
		__register('iso/counter', live.stream('counter', async () => 0, { merge: 'set' }));
		__register('iso/add', live(async (ctx) => {
			await enter();
			ctx.publish('counter', 'set', ++count);
			return ctx.user.id;
		}));
		server = await createTestServer({ handler: { ...realtime(), upgrade: () => users.shift() ?? {} } });
		const viewer = await connect({ id: 'viewer' });
		const alice = await connect({ id: 'alice' });
		const bob = await connect({ id: 'bob' });
		await viewer.rpc('iso/counter', [], { stream: true });
		const calls = [];
		for (const client of [alice, bob, alice]) { calls.push(client.rpc('iso/add')); await sleep(20); }
		expect((await Promise.all(calls)).map(r => r.data)).toEqual(['alice', 'bob', 'alice']);
		const values = () => viewer.frames.filter(f => f.topic === 'counter' && f.event === 'set').map(f => f.data);
		await until(() => values().length === 3, 'three values');
		expect(values()).toEqual([1, 2, 3]);
	});

	describe('an event that leaves at once', () => {
		afterEach(() => { for (const timer of _debounces.values()) clearTimeout(timer); _debounces.clear(); for (const { timer } of _throttles.values()) clearTimeout(timer); _throttles.clear(); });
		const once = {
			'publish()': (_ctx, topic, event, data) => publish(topic, event, data),
			'jitterMs': (ctx, topic, event, data) => ctx.publish(topic, event, data, { jitterMs: 1 }),
			'the first ctx.publishThrottled': (ctx, topic, event, data) => ctx.publishThrottled(topic, event, data, 40),
			'ctx.publishDebounced with every timer taken': (ctx, topic, event, data) => {
				for (let i = 0; i < 5000; i++) ctx.publishDebounced('filler', 'tick', { key: i }, 60_000);
				ctx.publishDebounced(topic, event, data, 60_000);
			},
			'live.shared.publish with jitterMs': (_ctx, topic, event, data) => live.shared.publish(topic, event, data, { jitterMs: 1 })
		};
		const held = {
			'ctx.publish': (ctx, topic, event, data) => ctx.publish(topic, event, data),
			'a synchronous ctx.batch(fn)': (ctx, topic, event, data) => ctx.batch(() => { ctx.publish(topic, event, data); })
		};
		it.each(Object.keys(once).flatMap(late => Object.keys(held).map(early => [late, early])))('%s comes after %s', async (late, early) => {
			const shared = late.startsWith('live.shared');
			const options = { merge: 'crud', key: 'id', ...(shared && { scope: 'shared' }) };
			__register('iso/orders', live.stream('orders', async () => [], options));
			__register('iso/other', live.stream('other', async () => [], { merge: 'crud', key: 'id' }));
			__register('iso/buy', live(async (ctx) => {
				if (shared) live.shared.publish('orders', 'created', { id: 1, state: 'open' });
				else held[early](ctx, 'orders', 'created', { id: 1, state: 'open' });
				held[early](ctx, 'other', 'created', { id: 2 });
				once[late](ctx, 'orders', 'updated', { id: 1, state: 'paid' });
				ctx.publish('other', 'created', { id: 3 });
				return true;
			}));
			server = await createTestServer({ handler: { ...realtime(), upgrade: () => users.shift() ?? {} } });
			const viewer = await connect({ id: 'viewer' });
			for (const path of ['iso/orders', 'iso/other']) await viewer.rpc(path, [], { stream: true });
			expect((await (await connect({ id: 'alice' })).rpc('iso/buy')).ok).toBe(true);
			const events = () => viewer.frames.filter(f => f.topic !== '__rpc' && f.data?.id).map(f => f.data.id + (f.data.state ?? ''));
			await until(() => events().length === 4, 'four events');
			expect(events()).toEqual(['1open', '2', '1paid', '3']);
		});

		it.each([['crud', '[{"id":1,"state":"paid"}]'], ['set', '{"id":1,"state":"paid"}']])('leaves an open page on the later value, merge %s', async (merge, last) => {
			__register('iso/page', live.stream('page', async () => (merge === 'crud' ? [] : null), { merge, ...(merge === 'crud' && { key: 'id' }) }));
			__register('iso/pay', live(async (ctx) => {
				ctx.publish('page', merge === 'crud' ? 'created' : 'set', { id: 1, state: 'open' });
				publish('page', merge === 'crud' ? 'updated' : 'set', { id: 1, state: 'paid' });
			}));
			server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'alice' }) } });
			const adapter = await import('svelte-adapter-uws/client'), client = await import('../src/client.js');
			const connection = adapter.connect({ url: server.wsUrl });
			let value;
			const stop = client.__stream('iso/page', { merge }).subscribe((next) => { value = next; });
			try {
				await until(() => value !== undefined, 'the first value');
				await client.__rpc('iso/pay')();
				await until(() => JSON.stringify(value) === last, 'the later value');
				await sleep(30);
				expect(JSON.stringify(value)).toBe(last);
			} finally { stop(); connection.close(); }
		});

		it('takes along what each of two platforms holds back', () => {
			const sent = [];
			const [one, two] = ['one', 'two'].map(name => _getCtxHelpers({
				connections: 1, publish: () => true, batch: () => {}, publishBatched(events) { sent.push(...events.map(e => name + e.data)); }
			}));
			one.publish('t', 'set', 1);
			two.publish('t', 'set', 2);
			_flushWaiting();
			expect(sent).toEqual(['one1', 'two2']);
			one.publish('t', 'set', 3);
			_flushWaiting();
			expect(sent).toEqual(['one1', 'two2', 'one3']);
		});

		it.each([
			['the platform that starts', undefined, ['one1', 'twoa', 'twob', 'two2']],
			['a third one too', 'three', ['one1', 'twoa', 'twob', 'threec', 'oned', 'two2']]
		])('loses nothing that a commit hook publishes on %s', async (_name, third, expected) => {
			const sent = [];
			const on = Object.fromEntries(['one', 'two', 'three'].map(name => [name, _getCtxHelpers({
				connections: 1, publish: () => true, batch: () => {},
				publishBatched(events) { for (const { data, options } of events) { sent.push(name + data); options?.onCommit?.({ delivered: true }); } }
			})]));
			on.one.publish('t', 'set', 1, { onCommit() {
				on.two.publish('t', 'set', 'a');
				on.two.publish('t', 'set', 'b');
				if (third) on[third].publish('t', 'set', 'c', { onCommit: () => { on.one.publish('t', 'set', 'd'); } });
			} });
			on.two.publish('t', 'set', 2);
			_flushWaiting();
			await sleep(1);
			expect(sent).toEqual(expected);
		});

		it('sends nothing of a ctx.batch(fn) before it is over, and nothing at all when it throws', async () => {
			__register('iso/list', live.stream('list', async () => [], { merge: 'crud', key: 'id' }));
			__register('iso/half', live(async (ctx, fails) => {
				await ctx.batch(async () => {
					ctx.publish('list', 'created', { id: 'inside' });
					publish('list', 'created', { id: 'at once' });
					await sleep(1);
					if (fails) throw new Error('no');
				});
			}));
			server = await createTestServer({ handler: { ...realtime(), upgrade: () => users.shift() ?? {} } });
			const viewer = await connect({ id: 'viewer' }), alice = await connect({ id: 'alice' });
			await viewer.rpc('iso/list', [], { stream: true });
			const ids = () => viewer.frames.filter(f => f.topic === 'list' && f.event === 'created').map(f => f.data.id);
			await alice.rpc('iso/half', [true]);
			await sleep(30);
			expect(ids()).toEqual(['at once']);
			await alice.rpc('iso/half', [false]);
			await until(() => ids().length === 3, 'the batch');
			expect(ids()).toEqual(['at once', 'at once', 'inside']);
		});

		it('leaves the events of two connections in frames and async contexts of their own', async () => {
			const enter = barrier(2), scope = new AsyncLocalStorage(), seen = [], batches = [];
			__register('iso/mine', live.stream('mine', async () => [], { merge: 'crud', key: 'id' }));
			__register('iso/both', live(async (ctx, last) => {
				await enter();
				ctx.publish('mine', 'created', { id: ctx.user.id }, { onCommit() { seen.push([ctx.user.id, scope.getStore()]); } });
				if (last) publish('mine', 'created', { id: 'last' });
			}));
			const hooks = realtime();
			server = await createTestServer({ handler: { ...hooks, upgrade: () => users.shift() ?? {}, message: (ws, ctx) => scope.run(ws.getUserData().id, () => hooks.message(ws, ctx)) } });
			const send = server.platform.publishBatched;
			server.platform.publishBatched = function (events, options) { batches.push(events.map(e => e.data.id)); return send.call(this, events, options); };
			const alice = await connect({ id: 'alice' }), bob = await connect({ id: 'bob' });
			const first = alice.rpc('iso/both');
			await sleep(20);
			await Promise.all([first, bob.rpc('iso/both', [true])]);
			expect(batches).toEqual([['alice'], ['bob']]);
			expect(seen).toEqual([['alice', 'alice'], ['bob', 'bob']]);
		});
	});

	it('keeps the order when a commit hook sends at once', async () => {
		const enter = barrier(2);
		__register('iso/notes', live.stream('notes', async () => [], { merge: 'crud', key: 'id' }));
		__register('iso/note', live(async (ctx, ids) => {
			await enter();
			ids.forEach((id, i) => ctx.publish('notes', 'created', { id }, i === 0 ? {
				onCommit() { ctx.batch([{ topic: 'notes', event: 'created', data: { id: id + '-hook' } }]); }
			} : undefined));
			return true;
		}));
		server = await createTestServer({ handler: { ...realtime(), upgrade: () => users.shift() ?? {} } });
		const viewer = await connect({ id: 'viewer' });
		const alice = await connect({ id: 'alice' });
		const bob = await connect({ id: 'bob' });
		await viewer.rpc('iso/notes', [], { stream: true });
		const first = alice.rpc('iso/note', [['a1', 'a2']]);
		await sleep(20);
		await Promise.all([first, bob.rpc('iso/note', [['b1', 'b2']])]);
		const ids = () => viewer.frames.filter(f => f.topic === 'notes' && f.event === 'created').map(f => f.data.id);
		await until(() => ids().length === 6, 'six notes');
		expect(ids().filter(id => !id.endsWith('-hook'))).toEqual(['a1', 'a2', 'b1', 'b2']);
	});

	it.each(['an alarm', 'live.tenant()'])('delivers the event of %s while another tenant is over its egress ceiling', async (source) => {
		__register('iso/feed', live.stream('feed', async () => [], { merge: 'crud', key: 'id' }));
		server = await createTestServer({
			egress: { windowMs: 60_000, tenant: { messages: 4 } },
			handler: {
				...realtime({ tenant: (user) => user.org }),
				upgrade: () => users.shift() ?? {},
				egressTenantOf: (topic) => (topic.startsWith('@t/') ? topic.slice(3, topic.indexOf('/', 3)) : null)
			}
		});
		const bob = await connect({ id: 'bob', org: 'globex' });
		await bob.rpc('iso/feed', [], { stream: true });
		const [acme, globex] = ['acme', 'globex'].map((org) => source === 'live.tenant()'
			? live.tenant(org)
			: _buildPersistedCtx(server.platform, _getCtxHelpers(server.platform), org));
		for (let i = 0; i < 4; i++) { acme.publish('feed', 'created', { id: i }); await sleep(1); }
		acme.publish('feed', 'created', { id: 'over' });
		globex.publish('feed', 'created', { id: 'bob' });
		await until(() => bob.frames.some((f) => f.data?.id === 'bob'), 'the event');
	});

	it('delivers live.shared.publish() on one topic while another topic is over its egress ceiling', async () => {
		__register('iso/news', live.stream((ctx, id) => 'news:' + id, async () => [], { merge: 'crud', key: 'id', scope: 'shared' }));
		server = await createTestServer({
			egress: { windowMs: 60_000, topic: { messages: 4 } },
			handler: { ...realtime(), upgrade: () => users.shift() ?? {} }
		});
		const bob = await connect({ id: 'bob' });
		await bob.rpc('iso/news', ['quiet'], { stream: true });
		for (let i = 0; i < 4; i++) { live.shared.publish('news:loud', 'created', { id: i }); await sleep(1); }
		live.shared.publish('news:loud', 'created', { id: 'over' });
		live.shared.publish('news:quiet', 'created', { id: 'quiet' });
		await until(() => bob.frames.some((f) => f.data?.id === 'quiet'), 'the event');
	});

	it('runs each onCommit hook in the AsyncLocalStorage scope of the handler that published', async () => {
		const enter = barrier(2);
		const scope = new AsyncLocalStorage();
		const seen = [];
		__register('iso/audit', live(async (ctx) => {
			await enter();
			ctx.publish('audit', 'created', { by: ctx.user.id }, {
				onCommit() { seen.push([ctx.user.id, scope.getStore()]); }
			});
			return true;
		}));
		const hooks = realtime({ tenant: (user) => user.org });
		server = await createTestServer({
			handler: {
				...hooks,
				upgrade: () => users.shift() ?? {},
				message: (ws, ctx) => scope.run(ws.getUserData().id, () => hooks.message(ws, ctx))
			}
		});
		const alice = await connect({ id: 'alice', org: 'acme' });
		const bob = await connect({ id: 'bob', org: 'globex' });
		await Promise.all([alice.rpc('iso/audit'), bob.rpc('iso/audit')]);
		await until(() => seen.length === 2, 'both commit hooks');
		expect(seen.sort()).toEqual([['alice', 'alice'], ['bob', 'bob']]);
	});
});
