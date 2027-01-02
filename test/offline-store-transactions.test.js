// The IndexedDB store puts what the queue writes in one go into one transaction,
// since an upload waits for it. That must not tie the writes together: each
// still succeeds or fails on its own.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIndexedDbStore } from '../src/client/offline-store.js';

/**
 * A database that is strict about transactions: one takes requests until the
 * task that opened it has ended, and is written in full or not at all.
 */
function strictIndexedDb() {
	const rows = new Map(), refused = new Set(), unreadable = new Set();
	/** @type {Array<{ mode: string, requests: string[] }>} */
	const transactions = [];
	const db = {
		objectStoreNames: { contains: () => true },
		close() {},
		transaction(_name, mode) {
			const log = { mode, requests: [] };
			const changes = [], requests = [];
			/** @type {any} */
			const tx = { error: null, onabort: null, oncomplete: null, abort() { ended = true; setTimeout(() => tx.onabort?.()); } };
			let active = true, ended = false;
			const ask = (name, key, run, change) => {
				if (!active) throw new DOMException('The transaction is not active.', 'TransactionInactiveError');
				log.requests.push(name + ' ' + key);
				/** @type {any} */
				const request = {};
				requests.push(() => { request.result = run?.(); request.onsuccess?.({}); });
				if (change) changes.push([key, change]);
				return request;
			};
			const read = (key) => {
				if (unreadable.has(key)) throw new Error('unreadable');
				return structuredClone(rows.get(key));
			};
			const within = ({ lower, upper }) => [...rows.keys()].filter((key) => key >= lower && key <= upper).sort();
			tx.objectStore = () => ({
				put(value, key) { const copy = structuredClone(value); return ask('put', key, undefined, () => rows.set(key, copy)); },
				delete(key) { return ask('delete', key, undefined, () => rows.delete(key)); },
				get(key) { return ask('get', key, () => read(key)); },
				getAllKeys(range) { return ask('keys', range.lower, () => within(range)); },
				getAll(range) { return ask('all', range.lower, () => within(range).map(read)); },
				openKeyCursor() { return ask('cursor', '', () => null); }
			});
			transactions.push(log);
			setTimeout(() => {
				active = false;
				if (ended) return;
				ended = true;
				try { for (const run of requests) run(); } catch (error) { tx.error = error; tx.onabort?.(); return; }
				if (changes.some(([key]) => refused.has(key))) {
					tx.error = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
					tx.onabort?.();
					return;
				}
				for (const [, change] of changes) change();
				tx.oncomplete?.();
			});
			return tx;
		}
	};
	return {
		rows, refused, unreadable, transactions,
		open() {
			/** @type {any} */
			const request = { result: db };
			setTimeout(() => request.onsuccess());
			return request;
		}
	};
}

const outcome = (promise) => promise.then(() => 'stored', (error) => error.name);
const nextTask = () => new Promise((resolve) => setTimeout(resolve));

describe('writes of the IndexedDB store', () => {
	let idb, store;
	beforeEach(async () => {
		idb = strictIndexedDb();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('IDBKeyRange', { bound: (lower, upper) => ({ lower, upper }) });
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		store = createIndexedDbStore();
		await store.put('b', 'old');
		idb.transactions.length = 0;
	});
	afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

	it('share a transaction when they come in one go, also from a promise', async () => {
		const first = [store.put('a', 1), store.delete('b')];
		await Promise.resolve();
		await Promise.all([...first, store.put('c', 3)]);
		expect(idb.transactions).toEqual([{ mode: 'readwrite', requests: ['put a', 'delete b', 'put c'] }]);
		expect([...idb.rows]).toEqual([['a', 1], ['c', 3]]);
	});

	it('open another one when the first takes no more', async () => {
		const first = store.put('a', 1);
		while (!idb.transactions.length) await Promise.resolve();
		for (let i = 0; i < 50; i++) await Promise.resolve();
		const second = store.put('c', 3);
		await Promise.all([first, second]);
		expect(idb.transactions.map(({ requests }) => requests)).toEqual([['put a'], ['put c']]);
		await store.put('d', 4);
		expect(Object.fromEntries(idb.rows)).toEqual({ a: 1, b: 'old', c: 3, d: 4 });
	});

	it('fail only if they cannot be stored themselves', async () => {
		idb.refused.add('c');
		const outcomes = await Promise.all([store.put('a', 1), store.put('c', 3), store.put('d', () => {}), store.delete('b')].map(outcome));
		expect(outcomes).toEqual(['stored', 'QuotaExceededError', 'DataCloneError', 'stored']);
		expect([...idb.rows]).toEqual([['a', 1]]);
	});

	it('do not come back over a later write of the same key', async () => {
		idb.refused.add('c');
		const first = [store.put('a', 'first'), store.put('c', 3)].map(outcome);
		while (!idb.transactions.length) await Promise.resolve();
		for (let i = 0; i < 50; i++) await Promise.resolve();
		const second = outcome(store.put('a', 'second'));
		expect(await Promise.all([...first, second])).toEqual(['QuotaExceededError', 'QuotaExceededError', 'stored']);
		await nextTask();
		expect(idb.rows.get('a')).toBe('second');
	});

	it('are all stored when there are more than one transaction takes', async () => {
		await Promise.all(Array.from({ length: 120 }, (_, n) => store.put('n' + n, n)));
		expect(idb.rows.size).toBe(121);
		expect(idb.transactions.map(({ requests }) => requests.length)).toEqual([50, 50, 20]);
	});
});

it('values asked for together are read together, and one that cannot be read does not hide the others', async () => {
	const idb = strictIndexedDb();
	vi.stubGlobal('indexedDB', idb);
	vi.stubGlobal('IDBKeyRange', { bound: (lower, upper) => ({ lower, upper }) });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const store = createIndexedDbStore();
		for (const key of ['a', 'b', 'c']) await store.put(key, key + '!');
		idb.transactions.length = 0;
		expect(await Promise.all(['c', 'a', 'x'].map((key) => store.get(key)))).toEqual(['c!', 'a!', undefined]);
		expect(idb.transactions.slice(0, 1)).toEqual([{ mode: 'readonly', requests: ['keys a', 'all a'] }]);
		idb.unreadable.add('b');
		const read = await Promise.allSettled(['a', 'b', 'c'].map((key) => store.get(key)));
		expect(read.map(({ status, value }) => value ?? status)).toEqual(['a!', 'rejected', 'c!']);
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	}
});
