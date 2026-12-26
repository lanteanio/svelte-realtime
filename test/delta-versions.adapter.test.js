// A returning page is told `unchanged` only when its rows are still right, and
// the example of docs/delta-sync.md keeps a page right, deletions included.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _prepareHmr, live, realtime } from '../src/server.js';

const poll = (fn) => expect.poll(fn, { interval: 5, timeout: 3000 });
let server, client, connection, stops;

beforeEach(async () => {
	vi.resetModules();
	stops = [];
	server = await createTestServer({ handler: realtime() });
	const adapter = await import('svelte-adapter-uws/client');
	client = await import('../src/client.js');
	connection = adapter.connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 40 });
	await adapter.ready();
});
afterEach(async () => {
	for (const stop of stops) stop();
	connection.close();
	await server.close();
	_prepareHmr();
});

/** Every answer to a stream subscribe, in order. */
function answers() {
	const seen = [];
	let first = true;
	stops.push(connection.on('__rpc').subscribe((m) => {
		if (!first && m) for (const a of m.data.batch ?? [m.data]) if (a.ok) seen.push(a.unchanged ? 'unchanged' : a.delta ? 'delta' : a.replay ? 'replay' : 'full');
	}));
	first = false;
	return seen;
}

async function offline(during) {
	client.simulateOffline();
	await poll(() => server.wsConnections.size).toBe(0);
	during?.();
	client.resumeOnline();
}

describe('a version that equals the one of the page', () => {
	function todo(name, version, loader, delta) {
		const db = { done: false, writes: 0 };
		const set = (done, publish = true) => {
			db.done = done;
			db.writes++;
			if (publish) server.platform.publish(name, 'updated', { id: 1, done });
		};
		__register('todo/' + name, live.public(live.stream(name, loader ? () => loader(db, set) : () => [{ id: 1, done: db.done }], {
			merge: 'crud', key: 'id', delta: { version: () => version(db), diff: () => [{ id: 1, done: db.done }], ...delta }
		})));
		const store = client.__stream('todo/' + name, { merge: 'crud', key: 'id' });
		let value;
		const mount = () => store.subscribe((rows) => { value = rows?.[0]?.done; });
		return { db, set, mount, value: () => value };
	}

	it.each(['an outage', 'leaving the page'])('does not keep a value that changed live and changed back during %s', async (how) => {
		const page = todo('hash', (db) => 'h' + db.done);
		let stop = page.mount();
		await poll(page.value).toBe(false);
		page.set(true);
		await poll(page.value).toBe(true);
		const seen = answers();
		if (how === 'an outage') await offline(() => page.set(false, false));
		else {
			stop();
			await Promise.resolve();
			page.set(false, false);
			stop = page.mount();
		}
		stops.push(stop);
		await poll(page.value).toBe(false);
		expect(seen).toEqual(['unchanged', 'full']);
		await offline();
		await poll(() => seen.length).toBe(3);
		expect(seen[2]).toBe('unchanged');
	});

	it('counts an event that arrived before the answer it was not part of', async () => {
		let first = true;
		const page = todo('early', (db) => 'h' + db.done, (db, set) => {
			const rows = [{ id: 1, done: db.done }];
			if (first) { first = false; set(true); }
			return rows;
		});
		stops.push(page.mount());
		await poll(page.value).toBe(true);
		await offline(() => page.set(false, false));
		await poll(page.value).toBe(false);
	});

	it('answers with one unchanged for a version that grows', async () => {
		const page = todo('counter', (db) => db.writes);
		stops.push(page.mount());
		await poll(page.value).toBe(false);
		page.set(true);
		await poll(page.value).toBe(true);
		const seen = answers();
		await offline();
		await poll(() => seen).toEqual(['delta']);
		await offline();
		await poll(() => seen).toEqual(['delta', 'unchanged']);
		await offline();
		await poll(() => seen).toEqual(['delta', 'unchanged', 'unchanged']);
		expect(page.value()).toBe(true);
	});

	it('sends the version along with missed events of the log', async () => {
		// The history answers the first return, the log the second one, and then the hash comes back.
		let log = null;
		const page = todo('log', (db) => 'h' + db.done, null, {
			diff: () => log ? null : [{ id: 1, done: page.db.done }],
			fromSeq: () => log
		});
		stops.push(page.mount());
		await poll(page.value).toBe(false);
		page.db.done = true;
		server.platform.publish('log', 'updated', { id: 1, done: true }, { seq: 1 });
		await poll(page.value).toBe(true);
		const seen = answers();
		await offline();
		await poll(() => seen).toEqual(['delta']);
		await offline(() => { page.set(false, false); log = [{ event: 'updated', data: { id: 1, done: false }, seq: 2 }]; });
		await poll(page.value).toBe(false);
		await offline(() => { page.set(true, false); log = null; });
		await poll(page.value).toBe(true);
		expect(seen).toEqual(['delta', 'replay', 'delta']);
	});

	it('delivers a write that landed while the loader ran and was never published', async () => {
		let late = true;
		const page = todo('late', (db) => db.writes, (db, set) => {
			const rows = [{ id: 1, done: db.done }];
			if (late) { late = false; set(true, false); }
			return rows;
		});
		stops.push(page.mount());
		await poll(page.value).toBe(false);
		await offline();
		await poll(page.value).toBe(true);
	});

	it('still loads when the version cannot be read', async () => {
		const page = todo('broken', () => { throw new Error('no version'); });
		stops.push(page.mount());
		await poll(page.value).toBe(false);
		page.set(true, false);
		await offline();
		await poll(page.value).toBe(true);
	});
});

it.each(['latest', 'presence', 'cursor'])('loads merge %s in full when diff returns null, as the guide says', async (merge) => {
	const db = { v: 1 };
	const rows = () => merge === 'latest' ? Array.from({ length: db.v }, (_, id) => ({ id })) : [{ key: 'k', v: db.v }];
	__register('other/' + merge, live.public(live.stream('other-' + merge, rows, { merge, delta: { version: () => db.v, diff: () => null } })));
	const store = client.__stream('other/' + merge, { merge });
	stops.push(store.subscribe(() => {}));
	await poll(() => store.current).toEqual(rows());
	db.v = 2;
	server.platform.publish('other-' + merge, { latest: 'created', presence: 'join', cursor: 'update' }[merge], rows().at(-1));
	await poll(() => store.current).toEqual(rows());
	const seen = answers();
	await offline(() => { db.v = 3; });
	await poll(() => store.current).toEqual(rows());
	expect(seen).toEqual(['full']);
});

describe('the example of the delta sync guide', () => {
	it.each([false, true])('removes rows that were deleted while the page was away, and loads in full when the log is too short (projected: %s)', async (projected) => {
		const guide = readFileSync(new URL('../docs/delta-sync.md', import.meta.url), 'utf8');
		const example = [...guide.matchAll(/```js\r?\n([\s\S]*?)```/g)].map((m) => m[1]).find((code) => code.includes('export const inventory'));
		const stock = new Map();
		const log = [];
		let trimmedThrough = 0, loads = 0;
		const write = (sku, quantity) => {
			const row = quantity === null ? null : { sku, quantity, supplier: 'internal' };
			if (row) stock.set(sku, row); else stock.delete(sku);
			log.push({ sku, row });
		};
		for (const [sku, n] of [['a', 1], ['b', 2], ['c', 3]]) write(sku, n);
		const db = {
			inventory: { all: () => { loads++; return [...stock.values()]; } },
			inventoryLog: { head: () => log.length, after: (v) => ({ trimmedThrough, entries: log.slice(Math.max(v, trimmedThrough)) }) }
		};
		const pick = ({ sku, quantity }) => ({ sku, quantity });
		const source = example.replace('export const', 'const').replace('delta: {', (projected ? 'transform: pick, piiRedact: (rows) => Array.isArray(rows) ? rows.map(pick) : pick(rows), ' : '') + 'delta: {');
		__register('stock/inventory', live.public(new Function('live', 'db', 'pick', source + '\nreturn inventory;')(live, db, pick)));
		const store = client.__stream('stock/inventory', { merge: 'crud', key: 'sku' });
		stops.push(store.subscribe(() => {}));
		const right = () => poll(() => store.current?.toSorted((a, b) => a.sku.localeCompare(b.sku)))
			.toEqual([...stock.values()].map(projected ? pick : (row) => row).toSorted((a, b) => a.sku.localeCompare(b.sku)));
		await right();
		await offline(() => { write('b', null); write('c', 20); write('d', 4); });
		await right();
		await offline(() => write('a', null));
		await right();
		expect(loads).toBe(1);
		await offline(() => { write('c', null); trimmedThrough = log.length; });
		await right();
		expect(loads).toBe(2);
	});
});
