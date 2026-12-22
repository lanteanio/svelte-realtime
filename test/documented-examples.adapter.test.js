import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as serverExports from '../src/server.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { findExample, runExample } from './helpers/doc-example.js';

const { __register, __registerAggregate, __registerEffect, live, onError, publish, realtime, _prepareHmr, _resetLifecycle } = serverExports;
const modules = { 'svelte-realtime/server': serverExports };
const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	_prepareHmr();
	_resetLifecycle();
});

const schema = (validate) => ({ '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value: validate(value) }) } });
const example = (text) => findExample('src/server.d.ts', text);

/** A server on which `?user=` and `?org=` of the socket URL sign the connection in. */
async function start(options) {
	const hooks = realtime({
		...options,
		upgrade({ url }) {
			const query = new URL(url, 'http://localhost').searchParams;
			return { id: query.get('user') ?? undefined, organization_id: query.get('org') ?? undefined, name: query.get('user') };
		}
	});
	const server = await createTestServer({
		handler: {
			...hooks,
			open(ws, ctx) {
				hooks.open(ws, ctx);
				serverExports.enableSignals(ws);
			}
		}
	});
	cleanups.push(() => server.close());
	return server;
}

/** A tab of its own: a fresh adapter client and a fresh realtime client. */
async function openTab(server, user, org = 'o1') {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const client = await import('../src/client.js');
	const connection = connect({ url: `${server.wsUrl}?user=${user}&org=${org}` });
	cleanups.push(() => connection.close());
	const watch = (store) => {
		const seen = { value: undefined };
		cleanups.push(store.subscribe((value) => { seen.value = value; }));
		return seen;
	};
	return { ...client, watch };
}

it.each([
	['heavyWork(input)', 'buildReport'],
	['log.info({ connectionId', 'createOrder'],
	['ctx.now()', 'serverTime'],
	['ctx.random.uuid()', 'newId'],
	['ctx.hlc()', 'stampEvent']
])('gives the client a function for the example with %s', async (text, name) => {
	const { content } = example(text);
	const directory = mkdtempSync(join(tmpdir(), 'realtime-type-docs-'));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	const file = join(directory, 'example.js');
	writeFileSync(file, "// realtime-allow-public\nimport { live, LiveError } from 'svelte-realtime/server';\n" + content);
	expect(_generateClientStubs(file, 'example', 'src/live')).toContain(`export const ${name} = __rpc("example/${name}"`);

	const { [name]: handler } = await runExample(example(text), {}, {
		live, LiveError: serverExports.LiveError,
		heavyWork: async (input) => ({ built: input }), log: { info() {} }, db: { orders: { create: async (input) => input } }
	});
	__register('example/' + name, live.public(handler));
	const tab = await openTab(await start(), 'u1');
	const answer = await tab.__rpc('example/' + name)('input');
	expect(answer).toEqual({
		buildReport: { built: 'input' },
		createOrder: 'input',
		serverTime: { at: expect.any(Number) },
		newId: { id: expect.stringMatching(/^[\da-f-]{36}$/) },
		stampEvent: { stamp: { wall: expect.any(Number), logical: expect.any(Number), nodeId: expect.any(String) } }
	}[name]);
});

it('creates one order per client order id and one charge per payment', async () => {
	const orders = [];
	const charges = [];
	const { createOrder } = await runExample(example('order:${ctx.user.id}'), {}, {
		live, OrderSchema: schema((value) => value),
		db: { orders: { insert: async (row) => { orders.push(row); return { id: orders.length, ...row }; } } }
	});
	const { charge } = await runExample(example('createIdempotencyStore(redis)'), {
		'svelte-adapter-uws-extensions/redis/idempotency': { createIdempotencyStore: () => undefined }
	}, { live, redis: {}, stripe: { charge: async (input) => {
		charges.push(input);
		await new Promise((resolve) => setTimeout(resolve, 100));
		return { id: 'ch_' + charges.length };
	} } });
	__register('orders/createOrder', createOrder);
	__register('payments/charge', charge);
	const server = await start();
	const tab = await openTab(server, 'u1');
	const order = { clientOrderId: 'c1', sku: 'A-1', userId: 'somebody else' };
	const first = await tab.__rpc('orders/createOrder')(order);
	expect(first).toEqual({ ...order, id: 1, userId: 'u1' });
	expect(await tab.__rpc('orders/createOrder')(order)).toEqual(first);
	expect(orders).toHaveLength(1);

	const { pay } = await runExample(example('payment.key'), { '$live/payments': { charge: tab.__rpc('payments/charge') } });
	const firstClick = pay();
	await expect.poll(() => charges.length).toBe(1);
	expect(await Promise.all([firstClick, pay()])).toEqual([{ id: 'ch_1' }, { id: 'ch_1' }]);
	expect(charges).toEqual([{ amount: 4200 }]);
});

it('runs each new order and payment of the idempotency guide once', async () => {
	const guide = (text) => findExample('docs/idempotency.md', text);
	const orders = [];
	const charges = [];
	const { createOrder } = await runExample(guide('keyFrom: (ctx, input)'), modules, {
		OrderSchema: schema((value) => value),
		db: { orders: { insert: async (row) => { orders.push(row); return { id: orders.length, ...row }; } } }
	});
	const { charge } = await runExample(guide('stripe.charge(input)'), modules, {
		PaymentSchema: schema((value) => value),
		stripe: { charge: async (input) => { charges.push(input); return { id: 'ch_' + charges.length }; } }
	});
	__register('orders/createOrder', createOrder);
	__register('payments/charge', charge);
	const tab = await openTab(await start(), 'u1');
	const { newDraft, submit } = await runExample(guide('newDraft'), { '$live/orders': { createOrder: tab.__rpc('orders/createOrder') } });
	const { newPayment, pay } = await runExample(guide('newPayment'), { '$live/payments': { charge: tab.__rpc('payments/charge') } });

	const drafts = [newDraft('A-1'), newDraft('B-2'), newDraft('A-1')];
	const answers = [];
	for (const draft of [...drafts, drafts[0]]) answers.push((await submit(draft)).id);
	expect(answers).toEqual([1, 2, 3, 1]);
	expect(orders.map(({ sku }) => sku)).toEqual(['A-1', 'B-2', 'A-1']);

	const payments = [newPayment(10), newPayment(20), newPayment(10)];
	const receipts = [];
	for (const payment of [...payments, payments[0]]) receipts.push((await pay(payment)).id);
	expect(receipts).toEqual(['ch_1', 'ch_2', 'ch_3', 'ch_1']);
	expect(charges).toEqual([{ amount: 10 }, { amount: 20 }, { amount: 10 }]);
});

it('charges once when the reply is lost and the user pays again', async () => {
	let charges = 0;
	let drop;
	const { charge } = await runExample(example('createIdempotencyStore(redis)'), {
		'svelte-adapter-uws-extensions/redis/idempotency': { createIdempotencyStore: () => undefined }
	}, { live, redis: {}, stripe: { charge: async () => { charges++; await drop?.(); return { id: 'ch_' + charges }; } } });
	let socket;
	__register('payments/charge', live.scoped((ctx) => { socket = ctx.ws; return true; }, charge));
	const tab = await openTab(await start(), 'u1');
	const { pay } = await runExample(example('payment.key'), { '$live/payments': { charge: tab.__rpc('payments/charge') } });
	drop = async () => { drop = null; socket.end(1012, 'restart'); };
	await expect(pay()).rejects.toMatchObject({ code: 'DISCONNECTED' });
	expect(await pay()).toEqual({ id: 'ch_1' });
	expect(charges).toBe(1);
}, 20000);

it.each([
	['src/server.d.ts', 'updateOrg', 'OrgSchema'],
	['docs/access-control.md', 'editOrgSettings', 'SettingsSchema']
])('updates the own organization only in %s', async (document, name, schemaName) => {
	const { [name]: handler } = await runExample(findExample(document, `const ${name} =`), {}, {
		live,
		// Drops unknown fields, as a schema library does by default.
		[schemaName]: schema(({ orgId, title }) => ({ orgId, title })),
		db: { orgs: { update: async (id, patch) => ({ id, ...patch }) } }
	});
	__register('orgs/update', handler);
	const server = await start();
	const update = (await openTab(server, 'u1', 'o1')).__rpc('orgs/update');
	expect(await update({ orgId: 'o1', title: 'New', owner: 'u1' })).toEqual({ id: 'o1', title: 'New' });
	await expect(update({ orgId: 'o2', title: 'New' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
	await expect(update(null)).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('averages the orders of the aggregate example', async () => {
	const { orderStats } = await runExample(example("topic: 'order-stats'"), {}, { live });
	__register('stats/orderStats', live.public(orderStats));
	__registerAggregate('stats/orderStats', orderStats);
	const tab = await openTab(await start(), 'u1');
	const stats = tab.watch(tab.__stream('stats/orderStats', { merge: 'set' }));
	await expect.poll(() => stats.value).toMatchObject({ count: 0, avgValue: 0 });
	publish('orders', 'created', { id: 1, amount: 10 });
	publish('orders', 'created', { id: 2, amount: 20 });
	await expect.poll(() => stats.value).toMatchObject({ count: 2, avgValue: 15 });
});

it('keeps all cards of the room example for every viewer', async () => {
	const cards = [{ id: 1, boardId: 'b1', title: 'One' }];
	const { board } = await runExample(example('db.cards.forBoard(boardId)'), {}, {
		live, LiveError: serverExports.LiveError,
		db: {
			members: { has: async (boardId, userId) => boardId === 'b1' && userId !== undefined && userId !== 'stranger' },
			cards: {
				forBoard: async (boardId) => cards.filter((card) => card.boardId === boardId),
				insert: async (card) => { cards.push({ id: cards.length + 1, ...card }); return cards.at(-1); }
			}
		}
	});
	__register('rooms/board/__data', board.__dataStream, 'rooms');
	__register('rooms/board/__action/addCard', board.__actions.addCard, 'rooms');
	const server = await start();
	const view = (tab) => tab.watch(tab.__stream('rooms/board/__data', { merge: 'crud', key: 'id' }, true)('b1'));
	const ann = await openTab(server, 'ann');
	const annSees = view(ann);
	const benSees = view(await openTab(server, 'ben'));
	await expect.poll(() => [annSees.value?.length, benSees.value?.length]).toEqual([1, 1]);
	await ann.__rpc('rooms/board/__action/addCard')('b1', 'Two');
	const titles = (seen) => seen.value?.map(({ title }) => title);
	await expect.poll(() => [titles(annSees), titles(benSees)]).toEqual([['One', 'Two'], ['One', 'Two']]);
	const lateSees = view(await openTab(server, 'cleo'));
	await expect.poll(() => titles(lateSees)).toEqual(['One', 'Two']);
	const stranger = await openTab(server, 'stranger');
	await expect(stranger.__rpc('rooms/board/__action/addCard')('b1', 'Three')).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('loads the clustered cron hooks', async () => {
	const calls = [];
	const hooks = await runExample(example('src/hooks.ws.js (clustered deployment)'), {
		...modules,
		'svelte-adapter-uws-extensions/redis/leader': { createLeader: () => ({ isLeader: () => true, stop: async () => calls.push('stop') }) },
		'svelte-adapter-uws-extensions/redis/pubsub': {
			createPubSubBus: () => ({ wrap: (platform) => platform, activate: async () => calls.push('activate'), deactivate: async () => calls.push('deactivate') })
		}
	}, { redis: {} });
	const server = await start();
	await hooks.init({ platform: server.platform });
	await hooks.shutdown();
	serverExports.configureCron(null);
	expect(calls).toEqual(['activate', 'stop', 'deactivate']);
});

it.each(['src/server.d.ts', 'docs/error-reporting.md'])('tags a failing effect with its export path in %s', async (document) => {
	const reports = [];
	await runExample(findExample(document, 'source?.path ?? path'), modules,
		{ sentry: { captureException: (error, { tags }) => reports.push([error.message, tags.live]) }, ...(document.endsWith('.ts') && { onError }) });
	__registerEffect('orders/mail', live.effect(['orders'], () => { throw new Error('no mail'); }));
	await start();
	publish('orders', 'created', { id: 1 });
	await expect.poll(() => reports).toEqual([['no mail', 'orders/mail']]);
	onError(() => {});
});

it('gives handlers the member of the platform example', async () => {
	const entries = [];
	let message;
	await runExample(example('ctx.platform.audit'), {}, {
		createMessage: (options) => { message = serverExports.createMessage(options); },
		audit: (entry) => entries.push(entry)
	});
	__register('notes/list', live.public(live.stream('notes', async () => [])));
	__register('notes/add', live.public(live(async (ctx, note) => {
		ctx.platform.audit(note.id);
		ctx.publish('notes', 'created', note);
	})));
	const tab = await openTab(await start({ message }), 'u1');
	const notes = tab.watch(tab.__stream('notes/list', { merge: 'crud', key: 'id' }));
	await expect.poll(() => notes.value).toEqual([]);
	await tab.__rpc('notes/add')({ id: 1 });
	await expect.poll(() => notes.value).toEqual([{ id: 1 }]);
	expect(entries).toEqual([1]);
});

it('answers a binary payload above maxSize and loses the connection only above the frame limit', async () => {
	const stored = new Map();
	const { uploadAvatar } = await runExample(findExample('docs/binary-rpc.md', 'maxSize'), modules,
		{ storage: { put: async (key, buffer) => stored.set(key, buffer.byteLength) } });
	__register('upload/uploadAvatar', uploadAvatar);
	const tab = await openTab(await start(), 'u1');
	const upload = (kilobytes) => tab.__binaryRpc('upload/uploadAvatar')(new ArrayBuffer(kilobytes * 1024), 'me.png');
	const { url, name } = await upload(500);
	expect(name).toBe('me.png');
	expect(stored.get(url.slice(1))).toBe(500 * 1024);
	await expect(upload(600)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
	await expect(upload(2048)).rejects.toMatchObject({ code: 'DISCONNECTED' });
	expect(stored.size).toBe(1);
});

it('shows a new row once to the sender and to others with the optimistic examples', async () => {
	const rows = [];
	const insert = live.public(live(async (ctx, row) => {
		rows.push(row);
		ctx.publish('rows', 'created', row);
		return row;
	}));
	__register('chat/messages', live.public(live.stream('rows', async () => [...rows], { merge: 'crud', key: 'id' })));
	__register('chat/insert', insert);
	const server = await start();
	const sender = await openTab(server, 'ann');
	const other = await openTab(server, 'ben');
	const messages = sender.__stream('chat/messages', { merge: 'crud', key: 'id' });
	const most = {};
	cleanups.push(messages.subscribe((value) => {
		for (const { id } of value ?? []) most[id] = Math.max(most[id] ?? 0, value.filter((row) => row.id === id).length);
	}));
	const mine = sender.watch(messages);
	const theirs = other.watch(other.__stream('chat/messages', { merge: 'crud', key: 'id' }));
	await expect.poll(() => [mine.value, theirs.value]).toEqual([[], []]);
	const chat = { sendMessage: sender.__rpc('chat/insert'), messages };
	const todos = { todos: messages, createTodo: chat.sendMessage };
	const guide = 'docs/optimistic-updates.md', types = 'src/client.d.ts';
	for (const [document, text, app] of [
		[guide, 'await sendMessage.createOptimistic('], [guide, 'await optimisticSend('], [guide, 'await messages.createOptimistic('],
		[types, 'await optimisticSend('], [types, 'await messages.createOptimistic('], [types, 'createTodo(row)', todos]
	]) await runExample(findExample(document, text), { '$live/chat': chat }, app ?? (document === guide ? chat : {}));
	expect(rows).toHaveLength(9);
	await expect.poll(() => [mine.value, theirs.value]).toEqual([rows, rows]);
	expect(Object.values(most)).toEqual(Array(9).fill(1));
});

it('drops only a repeat of the same call in the skip examples', async () => {
	const { nudge } = await runExample(example('ctx.skip('), {}, { live, LiveError: serverExports.LiveError });
	__register('users/nudge', nudge);
	const server = await start();
	const ann = await openTab(server, 'ann');
	const ben = await openTab(server, 'ben');
	const received = [];
	cleanups.push(ben.onSignal('ben', (event, data) => received.push([event, data])));
	await ben.__rpc('users/nudge')('nobody');
	await ann.__rpc('users/nudge')('ben');
	await ann.__rpc('users/nudge')('ben');
	await ann.__rpc('users/nudge')('cleo');
	await (await openTab(server, 'dan')).__rpc('users/nudge')('ben');
	await expect.poll(() => received).toEqual([['nudge', { from: 'ann' }], ['nudge', { from: 'dan' }]]);
	const nested = (source) => source.split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
	const { content } = example('ctx.skip(');
	expect(nested(findExample('MIGRATION.md', 'nudge:').content)).toBe(nested(content));
});

it('reloads a list of large rows after a notification and after a reconnect', async () => {
	let socket;
	const { orderChanges, listOrders } = await runExample(findExample('docs/postgres-notify.md', 'order-changes:${ctx.user.id}'), modules,
		{ db: { orders: { forUser: async (userId) => [{ id: 1, userId }] } } });
	__register('orders/orderChanges', orderChanges);
	__register('orders/listOrders', live.scoped((ctx) => { socket = ctx.ws; return true; }, listOrders));
	const server = await start();
	const tab = await openTab(server, 'u1');
	const changes = [];
	cleanups.push(tab.__stream('orders/orderChanges', { merge: 'set' }).subscribe((value) => { if (value) changes.push(value); }));
	await expect.poll(() => changes).toEqual([{ loadedAt: expect.any(Number) }]);
	expect(await tab.__rpc('orders/listOrders')()).toEqual([{ id: 1, userId: 'u1' }]);
	// What the bridge does with the trigger's payload.
	server.platform.publish('order-changes:u1', 'set', { id: 7 });
	server.platform.publish('order-changes:u2', 'set', { id: 8 });
	await expect.poll(() => changes.slice(1)).toEqual([{ id: 7 }]);
	socket.end(1012, 'restart');
	await expect.poll(() => changes.slice(2), { timeout: 10000 }).toEqual([{ loadedAt: expect.any(Number) }]);
}, 20000);
