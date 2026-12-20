// Connections resuming in the same turn need independent delivery decisions
// and commit hooks in each publisher's async context.

import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _resetLifecycle } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';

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
	])('keeps detached %s events out of another socket\'s %s flush', async (surface, flush) => {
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
		expect(immediate).toEqual([[3, second]]);
		expect(seen).toEqual([[3, second], [1, first], [2, first]]);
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
