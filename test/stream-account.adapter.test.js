import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { writable } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __stream, simulateOffline, resumeOnline } from '../src/client.js';

const poll = read => expect.poll(read, { timeout: 3000, interval: 5 });
let server, connection, account, off, serial = 0;

beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: {
		...realtime(), upgrade: () => ({ id: account })
	} });
	server.platform.replay = createReplay({ size: 10 });
});

function signIn(id) {
	account = id;
	connection = connect({ url: server.wsUrl });
}

afterEach(() => {
	off?.();
	connection?.close();
});

afterAll(async () => {
	await server?.close();
	_prepareHmr();
});

async function start(kind) {
	signIn('ann');
	const name = 'account' + ++serial;
	const path = name + '/feed';
	const topic = kind === 'replay' ? name : ctx => name + ':' + ctx.user.id;
	const loads = [];
	const gate = Promise.withResolvers();
	const loader = async ({ user, cursor }) => {
		if (cursor != null) return { data: [{ id: user.id + '-page' }], hasMore: false };
		loads.push(user.id);
		if (user.id === 'bob') await gate.promise;
		return { data: [{ id: user.id }], cursor: user.id, hasMore: true };
	};
	const delta = kind === 'unchanged' || kind === 'diff' ? {
		version: ctx => kind === 'diff' && ctx.user.id === 'bob' ? 2 : 1,
		diff: (_, ctx) => [{ id: ctx.user.id }]
	} : undefined;
	const feed = kind === 'channel' ? live.channel(topic, { merge: 'latest' })
		: live.stream(topic, loader, { merge: 'crud', key: 'id', delta, replay: kind === 'replay' });
	__register(path, kind === 'denied' ? live.scoped(ctx => ctx.user.id === 'ann', feed) : feed);
	if (kind === 'replay') server.platform.replay.publish(server.platform, name, 'created', { id: 'ann' });
	const store = __stream(path, { merge: kind === 'channel' ? 'latest' : 'crud' });
	const values = [];
	const watch = () => { off = store.subscribe(rows => values.push(rows)); };
	watch();
	await poll(() => store.phase.current).toBe('attached');
	if (kind === 'channel') server.platform.publish(name + ':ann', 'message', { id: 'ann' });
	await poll(() => store.current).toEqual([{ id: 'ann' }]);
	return { store, name, loads, values, watch, gate };
}

for (const released of [false, true]) {
	it.each(['orders', 'denied', 'channel', 'replay', 'unchanged', 'diff'])(
		'starts %s without old account rows on a new connection (released: ' + released + ')', async kind => {
			const { store, loads, values, watch, gate, name } = await start(kind);
			try {
				if (released) {
					off();
					await Promise.resolve();
				}
				connection.close({ leave: true });
				if (!released) expect(store.current).toEqual([{ id: 'ann' }]);
				values.length = 0;
				signIn('bob');
				if (released) watch();
				expect(store.current).toBeUndefined();
				expect([store.hasMore, store.cursor]).toEqual([false, null]);
				gate.resolve();
				if (kind === 'denied') {
					await poll(() => store.error.current?.code).toBe('FORBIDDEN');
					expect(store.current).toBeUndefined();
				} else {
					await poll(() => store.phase.current).toBe('attached');
					if (kind === 'channel') server.platform.publish(name + ':bob', 'message', { id: 'bob' });
					else expect(loads).toEqual(['ann', 'bob']);
					await poll(() => store.current).toEqual([{ id: 'bob' }]);
				}
				expect(values.flat()).not.toContainEqual({ id: 'ann' });
			} finally { gate.resolve(); }
		}
	);
}

it.each(['unchanged', 'diff', 'channel'])('discards %s state when a reconnect binds a different topic', async kind => {
	const { store, loads, gate, name } = await start(kind);
	simulateOffline();
	expect(store.current).toEqual([{ id: 'ann' }]);
	account = 'bob';
	gate.resolve();
	resumeOnline();
	await poll(() => store.status.current).toBe('connected');
	if (kind === 'channel') server.platform.publish(name + ':bob', 'message', { id: 'bob' });
	else expect(loads).toEqual(['ann', 'bob']);
	await poll(() => store.current).toEqual([{ id: 'bob' }]);
});

it.each([true, false])('discards a page and its baseline when it answers on a different topic (released: %s)', async released => {
	const { store, watch, gate, values } = await start('orders');
	try {
		if (released) {
			off();
			await Promise.resolve();
		}
		simulateOffline();
		account = 'bob';
		const page = store.loadMore();
		resumeOnline();
		expect(await page).toBe(false);
		expect(store.current).toBeUndefined();
		expect(store.cursor).toBeNull();
		expect(values.flat()).not.toContainEqual({ id: 'bob-page' });
		values.length = 0;
		if (released) watch();
		gate.resolve();
		await poll(() => store.current).toEqual([{ id: 'bob' }]);
		expect(values.flat()).not.toContainEqual({ id: 'ann' });
	} finally { gate.resolve(); }
});

it('clears a retained list even if it is reopened before the next connection', async () => {
	const { store, watch, gate } = await start('orders');
	off();
	await Promise.resolve();
	connection.close();
	watch();
	expect(store.current).toBeUndefined();
	expect(store.error.current?.code).toBe('CONNECTION_CLOSED');
	gate.resolve();
});

it('clears cached projections, page controls, optimistic drafts and undo before a retained stream is read', async () => {
	const { store, gate } = await start('orders');
	store.enableHistory();
	store.optimistic('created', { id: 'draft' });
	const ids = store.map(row => row.id);
	expect(ids.current).toContain('ann');
	off();
	await Promise.resolve();
	connection.close();
	signIn('bob');
	gate.resolve();
	expect(ids.current).toEqual([]);
	expect(store.canUndo).toBe(false);
	expect(await store.loadMore()).toBe(false);
	let before;
	await store.mutate(async () => {}, draft => { before = draft; return []; });
	expect(before).toEqual([]);
});

it.each([true, false])('handles close inside another store notification (hydrated: %s)', async hydrated => {
	const { store, watch, gate } = await start('orders');
	off();
	await Promise.resolve();
	const change = writable(false);
	const stop = change.subscribe(value => {
		if (!value) return;
		connection.close();
		if (hydrated) store.hydrate([{ id: 'bob' }]);
		watch();
	});
	change.set(true);
	stop();
	gate.resolve();
	expect(store.current).toEqual(hydrated ? [{ id: 'bob' }] : undefined);
});

it('resets the model before notifying a subscriber that can undo', async () => {
	const { store, gate } = await start('orders');
	store.enableHistory();
	store.optimistic('created', { id: 'draft' });
	const seen = [];
	const stop = store.subscribe(rows => {
		if (!rows) {
			seen.push([store.canUndo, store.hasMore, store.cursor]);
			store.undo();
		}
	});
	connection.close();
	signIn('bob');
	stop();
	gate.resolve();
	expect(seen).toEqual([[false, false, null]]);
	expect(store.current).toBeUndefined();
	await store.attach();
	store.detach();
});

it('ignores a previous draft if the operation itself switches accounts', async () => {
	const { store, gate } = await start('orders');
	try {
		await store.mutate(async () => {
			connection.close();
			signIn('bob');
		}, { event: 'created', data: { id: 'draft' } });
		expect(store.current).toBeUndefined();
	} finally { gate.resolve(); }
});

it.each([true, false])('does not restore a previous mutation across close and connect (hydrated: %s)', async hydrated => {
	const { store, gate } = await start('orders');
	const op = Promise.withResolvers();
	const pending = store.mutate(() => op.promise, { event: 'created', data: { id: 'draft' } });
	expect(store.current).toHaveLength(2);
	connection.close();
	const rows = hydrated ? [{ id: 'from load' }] : undefined;
	if (hydrated) store.hydrate(rows);
	signIn('bob');
	op.reject(new Error('cancelled'));
	await expect(pending).rejects.toThrow('cancelled');
	try {
		expect(store.current).toEqual(rows);
		gate.resolve();
		await store.attach();
		store.detach();
		await poll(() => store.current).toEqual([{ id: 'bob' }]);
	} finally { gate.resolve(); }
});
