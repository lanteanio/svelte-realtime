// The page may keep every array it gets from a stream, and hands its own to
// hydrate() and optimistic(). None of them may change afterwards, whatever
// arrives. Real server, adapter client and stream client, with and without
// animation frames.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ids = rows => rows.map(row => row.id ?? row.key).join();

describe.each([['at once', false], ['in animation frames', true]])('with events applied %s', (_name, frames) => {
	let server, conn, client, n = 0;

	beforeAll(async () => {
		vi.resetModules();
		_resetLifecycle();
		server = await createTestServer({ handler: realtime() });
		const { connect } = await import('svelte-adapter-uws/client');
		conn = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
		if (frames) {
			vi.stubGlobal('window', globalThis);
			vi.stubGlobal('requestAnimationFrame', run => setTimeout(run, 2));
			vi.stubGlobal('cancelAnimationFrame', clearTimeout);
		}
		client = await import('../src/client.js');
	});

	afterAll(async () => {
		vi.unstubAllGlobals();
		conn?.close();
		await server?.close();
		_prepareHmr();
	});

	/** Every array that somebody holds, with what it was at that time. */
	function watch(store) {
		const held = [];
		const keep = rows => { if (Array.isArray(rows)) held.push([rows, JSON.stringify(rows)]); return rows; };
		const stop = store.subscribe(keep);
		return {
			keep,
			stop,
			check() {
				expect(held.length).toBeGreaterThan(1);
				for (const [rows, json] of held) expect(JSON.stringify(rows)).toBe(json);
			}
		};
	}

	function declare(options, read) {
		const topic = 'own-' + ++n + '-' + frames;
		const path = topic + '/items';
		const d = { topic, path, loads: 0, publish: (event, data) => server.platform.publish(topic, event, data) };
		__register(path, live.public(live.stream(topic, ctx => { d.loads++; return read(ctx); }, options)));
		return d;
	}

	const settled = async (store, expected) => {
		await expect.poll(() => ids(store.current ?? []), { timeout: 3000, interval: 5 }).toBe(expected);
	};

	it.each(['nothing pending', 'a mutate() pending'])('replays missed events, %s', async pending => {
		const rows = new Map([1, 2, 3, 4].map(id => [id, { id }]));
		const d = declare({ merge: 'crud', key: 'id', replay: true }, () => [...rows.values()]);
		server.platform.replay = createReplay({ size: 50 });
		const write = (event, row) => {
			if (event === 'deleted') rows.delete(row.id); else rows.set(row.id, row);
			server.platform.replay.publish(server.platform, d.topic, event, row);
		};
		write('created', { id: 4 });
		const store = client.__stream(d.path, { merge: 'crud' });
		const pages = watch(store);
		await store.attach();
		const done = Promise.withResolvers();
		const change = pending === 'nothing pending' ? null : store.mutate(() => done.promise, { event: 'created', data: { id: 'mine' } });
		client.simulateOffline();
		write('deleted', { id: 1 });
		write('updated', { id: 2, text: 'new' });
		write('created', { id: 5 });
		write('deleted', { id: 3 });
		client.resumeOnline();
		await settled(store, change ? '2,4,5,mine' : '2,4,5');
		expect(store.current[0].text).toBe('new');
		expect(d.loads).toBe(1);
		done.resolve();
		await change;
		pages.check();
		pages.stop();
		store.detach();
	});

	it('merges the rows of a delta answer', async () => {
		let version = 1;
		const rows = new Map([1, 2, 3].map(id => [id, { id }]));
		const d = declare({
			merge: 'crud', key: 'id',
			delta: { version: () => version, diff: () => [{ id: 1, _deleted: true }, { id: 2, text: 'new' }, { id: 4 }] }
		}, () => [...rows.values()]);
		const store = client.__stream(d.path, { merge: 'crud' });
		const pages = watch(store);
		await store.attach();
		client.simulateOffline();
		version = 2;
		client.resumeOnline();
		await settled(store, '2,3,4');
		expect(d.loads).toBe(1);
		pages.check();
		pages.stop();
		store.detach();
	});

	it.each([['leave', { key: 'a' }], ['update', { key: 'b', x: 1 }], ['join', { key: 'd' }]])('finishes an edit whose data makes another one (%s)', async (event, data) => {
		const store = client.__stream('own/nested-' + event, { merge: 'presence' });
		const pages = watch(store);
		store.hydrate([{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
		store.optimistic('update', { key: 'c', get typing() { store.optimistic(event, data); return true; } });
		expect(store.current.find(entry => entry.key === 'c').typing).toBe(true);
		pages.check();
		pages.stop();
	});

	it('puts events that waited for the answer on top of rows given to hydrate()', async () => {
		let gate = null;
		const d = declare({ merge: 'crud', key: 'id' }, async () => {
			const rows = [{ id: 1 }, { id: 2 }];
			await gate?.promise;
			return rows;
		});
		gate = Promise.withResolvers();
		const store = client.__stream(d.path, { merge: 'crud' });
		const given = [{ id: 1 }, { id: 2 }];
		const pages = watch(store);
		pages.keep(given);
		store.hydrate(given);
		await expect.poll(() => d.loads).toBe(1);
		d.publish('created', { id: 3 });
		d.publish('deleted', { id: 1 });
		await sleep(20);
		gate.resolve();
		await settled(store, '2,3');
		d.publish('deleted', { id: 2 });
		d.publish('created', { id: 4 });
		await settled(store, '3,4');
		pages.check();
		pages.stop();
		store.detach();
	});

	it.each([
		['crud', 'created', 'deleted'],
		['latest', 'push', null],
		['presence', 'join', 'leave'],
		['cursor', 'update', 'remove']
	])('applies local and live edits to a %s stream', async (merge, add, remove) => {
		const key = merge === 'crud' ? 'id' : 'key';
		const d = declare({ merge, key: 'id' }, () => [{ [key]: 1 }, { [key]: 2 }]);
		const store = client.__stream(d.path, { merge });
		const pages = watch(store);
		await store.attach();
		const undo = store.optimistic(add, { [key]: 'mine' });
		expect(ids(store.current)).toBe('1,2,mine');
		d.publish(add, { [key]: 3 });
		await expect.poll(() => ids(store.current)).toContain('3');
		undo();
		if (remove) store.optimistic(remove, { [key]: 1 });
		d.publish(add, { [key]: 4 });
		await expect.poll(() => ids(store.current)).toContain('4');
		const own = pages.keep([{ [key]: 7 }]);
		store.optimistic('refreshed', own);
		d.publish(add, { [key]: 8 });
		await settled(store, merge === 'crud' || merge === 'latest' ? '7,8' : ids(store.current));
		await expect.poll(() => ids(store.current)).toContain('8');
		pages.check();
		pages.stop();
		store.detach();
	});

	describe.each(['a list', 'a page'])('after a refreshed event with %s', shape => {
		it.each([
			['crud', 'created', false],
			['crud', 'created', true],
			['latest', 'push', false],
			['latest', 'push', true],
			['presence', 'join', false],
			['cursor', 'update', false],
			['cursor', 'update', true]
		])('two %s stores on one topic show a later %s once (mutate() pending: %s)', async (merge, event, pending) => {
			const key = merge === 'crud' ? 'id' : 'key';
			const d = declare({ merge, key: 'id' }, () => [{ [key]: 1 }]);
			const stream = client.__stream(d.path, { merge }, true);
			const stores = [stream('a'), stream('b')];
			const pages = stores.map(watch);
			await Promise.all(stores.map(store => store.attach()));
			const done = Promise.withResolvers();
			const changes = pending ? stores.map(store => store.mutate(() => done.promise, rows => rows)) : [];
			const rows = [{ [key]: 1 }, { [key]: 5 }];
			d.publish('refreshed', shape === 'a list' ? rows : { data: rows, hasMore: true, cursor: 5 });
			for (const store of stores) await settled(store, '1,5');
			d.publish(event, { [key]: 3 });
			for (const store of stores) await settled(store, '1,5,3');
			done.resolve();
			await Promise.all(changes);
			for (const store of stores) expect(ids(store.current)).toBe('1,5,3');
			stores[0].optimistic(event, { [key]: 'mine' });
			expect(ids(stores[0].current)).toBe('1,5,3,mine');
			expect(ids(stores[1].current)).toBe('1,5,3');
			for (const page of pages) { page.check(); page.stop(); }
			for (const store of stores) store.detach();
		});
	});
});
