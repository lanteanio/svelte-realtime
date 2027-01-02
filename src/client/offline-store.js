// Durable persistence seam for the offline mutation queue: a tiny async
// key-value contract with an IndexedDB implementation (the browser's
// persistent structured storage - the only thing that survives a reload) and
// an in-memory fallback (SSR, node tests, storage-denied browsers). The queue
// logic in misc.js/rpc.js talks ONLY to the contract, so tests inject a fake
// with zero DOM dependencies and the determinism guard sees no raw
// clock/timer/random usage (ids and stamps come from the caller).
//
// Failure posture: persistence is an UPGRADE to the in-memory queue, never a
// dependency. A broken/blocked IndexedDB (private windows, storage pressure,
// corrupted profiles) degrades to exactly the pre-persistence behavior after
// a per-operation dev warning instead of breaking the queue: deletes swallow storage
// errors, `put` rejects when nothing was stored, so the queue knows which
// mutations exist only in memory, and `getAll` rejects when it could not
// read, so the queue never writes over rows it has not seen.

import { _IS_DEV } from './internal-state.js';
import { setTimer, clearTimer, now } from '../client-runtime.js';

const DB_NAME = 'svelte-realtime';
const STORE_NAME = 'offline';

export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Recognize expiry without inventing an age for a row with no timestamp. */
export function _offlineExpiry(value, retentionMs) {
	const queuedAt = Number.isFinite(value?.queuedAt) ? value.queuedAt : Infinity;
	const storedExpiry = Number.isFinite(value?.expiresAt) ? value.expiresAt : queuedAt + DEFAULT_RETENTION_MS;
	return retentionMs === undefined ? storedExpiry : Math.min(storedExpiry, queuedAt + retentionMs);
}

const _ROW_KEY_RE = /^q:(.+):(\d{12})(?::t[0-9a-f]{12})?$/;

/**
 * Whether `key` is a valid offline queue row key, either the legacy
 * `q:<persistKey>:<12 digits>` form or the tab-disambiguated
 * `q:<persistKey>:<12 digits>:t<12 hex>` form with a non-zero sequence.
 * @param {unknown} key
 * @returns {boolean}
 */
export function _isOfflineRowKey(key) {
	if (typeof key !== 'string') return false;
	const m = _ROW_KEY_RE.exec(key);
	return m !== null && Number(m[2]) > 0;
}

/** The persistKey of a queue row key (`q:<persistKey>:<12 digits>[:t<12 hex>]`). */
function _namespaceOfRow(key) {
	const m = typeof key === 'string' ? _ROW_KEY_RE.exec(key) : null;
	return m ? m[1] : key.slice(2, -13);
}

/**
 * Whether open-time retention acts on a checkpoint: one past its expiry
 * whose namespace holds no queue row is deleted, and one with no expiry is
 * stamped with the default retention from now.
 * @param {any} value
 * @param {number} at
 * @param {boolean} occupied
 */
function _checkpointDue(value, at, occupied) {
	if (!value || typeof value !== 'object') return false;
	if (!Number.isFinite(value.expiresAt)) return true;
	return value.expiresAt <= at && !occupied;
}

const STORAGE_TIMEOUT_MS = 5000;
// The most writes in one transaction, which has to end within that time.
const MAX_WRITES = 50;
/**
 * Spread and independently loaded clients retain memory-store identity
 * and health information without adding fields to serialized records.
 */
const _STORE_META = Symbol.for('svelte-realtime.offlineStore');
export function _offlineStoreHealth(store) { return store?.[_STORE_META]?.health; }
/**
 * Expired rows of `persistKey` are left to the queue that restores them, which
 * tells the app what it deletes.
 */
export function _leaveExpired(store, persistKey) {
	const meta = store?.[_STORE_META];
	if (meta) meta.restoredBy = persistKey;
}
export function _markOfflineRowsErased(store, keys) {
	const health = _offlineStoreHealth(store);
	if (health) for (const key of keys) health.unreadable.delete(key);
}
const _storageWarned = /* @__PURE__ */ new Set();
function _warnStorage(err, operation) {
	if (_IS_DEV && !_storageWarned.has(operation)) {
		_storageWarned.add(operation);
		const consequence = operation === 'write'
			? 'the mutation was not stored and will not survive a reload'
			: operation === 'delete' || operation === 'clear'
				? 'stored mutations may remain and replay after a reload'
				: 'stored mutations could not be read';
		console.warn('[svelte-realtime] offline persistence ' + operation + ' failed; ' + consequence + '. Cause: ' +
			(err && err.message ? err.message : err == null ? 'operation aborted' : String(err)));
	}
}

/**
 * @typedef {Object} OfflineStore
 * @property {(prefix: string) => Promise<Array<{ key: string, value: any }>>} getAll - Every entry whose key starts with `prefix`, key-sorted. Rejects when the entries could not be read.
 * @property {(prefix: string) => Promise<string[]>} [keys] - Optional keys-only scan; pair with get to isolate unreadable values.
 * @property {(key: string) => Promise<any>} [get] - Optional single-value read; rejects when the value cannot be read.
 * @property {(key: string, value: any) => Promise<void>} put - Resolves once the value is stored, rejects when it could not be.
 * @property {(key: string, options: { now: number, retentionMs: number }) => Promise<boolean>} [deleteExpired] - Atomically delete only if the current value is expired; rejects unconfirmed deletion.
 * @property {(key: string) => Promise<void>} delete
 * @property {(prefix: string) => Promise<void>} clear - Delete every entry whose key starts with `prefix`.
 */

/**
 * @internal Whether a successful write to `store` outlives the page.
 * @param {OfflineStore} store
 * @returns {boolean}
 */
export function _isDurableStore(store) {
	return store?.[_STORE_META]?.durable !== false;
}

/**
 * @internal Whether `store` is shared across concurrent tabs on the same origin.
 * @param {OfflineStore | null | undefined} store
 * @returns {boolean}
 */
export function _isTabScopedStore(store) {
	// Browser stores can share data even through a delegating wrapper.
	// Server-side stores have no browser lifecycle or adjacent tabs.
	return !!store && (store[_STORE_META]?.durable ?? typeof globalThis.addEventListener === 'function');
}

/**
 * In-memory store: the SSR / node / fallback implementation. Same contract,
 * process lifetime only.
 * @returns {OfflineStore}
 */
export function createMemoryStore() {
	const map = new Map();
	const store = {
		[_STORE_META]: { durable: false },
		async getAll(prefix) {
			const out = [];
			for (const [key, value] of map) {
				if (key.startsWith(prefix)) out.push({ key, value });
			}
			out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
			return out;
		},
		async keys(prefix) { return [...map.keys()].filter(key => key.startsWith(prefix)).sort(); },
		async get(key) { return map.get(key); },
		async put(key, value) {
			map.set(key, value);
		},
		async delete(key) {
			map.delete(key);
		},
		async deleteExpired(key, options) {
			if (_offlineExpiry(map.get(key), options.retentionMs) > options.now) return false;
			return map.delete(key);
		},
		async clear(prefix) {
			for (const key of [...map.keys()]) {
				if (key.startsWith(prefix)) map.delete(key);
			}
		}
	};
	return store;
}

/**
 * IndexedDB store. Opens the database lazily on first use (never at module
 * load - SSR imports this file). Failures degrade to no-ops after the
 * per-operation dev warning, except that `put` rejects when nothing was stored and
 * `getAll` rejects when a read failed.
 * @returns {OfflineStore}
 */
export function createIndexedDbStore() {
	/** @type {Promise<IDBDatabase | null> | null} */
	let dbPromise = null;
	let cleanupPromise = null;
	const health = { unreadable: new Set(), failedErasure: false };
	/** @type {{ durable: boolean, health: any, restoredBy?: string }} */
	const meta = { durable: true, health };
	/**
	 * The namespaces this page has read. A store of the app that hands its calls
	 * to this one does not say whose queue it is, but every restore begins with a
	 * scan, which is also what opens the database.
	 * @type {Set<string>}
	 */
	const scanned = new Set();
	/** @param {string} prefix */
	const noteScan = (prefix) => { if (prefix.startsWith('q:')) scanned.add(prefix.slice(2, -1)); };
	/** @param {string} namespace */
	const restoredHere = (namespace) => meta.restoredBy === undefined ? scanned.has(namespace) : namespace === meta.restoredBy;

	function open() {
		if (dbPromise) return dbPromise;
		/** @type {Promise<IDBDatabase | null>} */
		const pending = new Promise((resolve) => {
			let settled = false;
			const finish = (db, err) => {
				if (settled) { if (db) db.close(); return; }
				settled = true;
				clearTimer(timer);
				if (err) _warnStorage(err, 'open');
				resolve(db);
			};
			const timer = setTimer(() => finish(null, new Error('database open timed out')), STORAGE_TIMEOUT_MS);
			try {
				const req = indexedDB.open(DB_NAME, 1);
				req.onupgradeneeded = () => {
					const db = req.result;
					if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
				};
				req.onsuccess = () => {
					const db = req.result;
					if (settled) { db.close(); return; }
					db.onclose = () => { if (dbPromise === pending) dbPromise = null; };
					db.onversionchange = () => {
						if (dbPromise === pending) dbPromise = null;
						db.close();
					};
					cleanupPromise = purgeExpired(db).catch(err => {
						if (dbPromise === pending) { dbPromise = null; db.close(); }
						throw err;
					});
					finish(db);
				};
				req.onerror = () => finish(null, req.error || new Error('database open failed'));
				req.onblocked = () => finish(null, new Error('database open blocked'));
			} catch (err) {
				finish(null, err);
			}
		});
		dbPromise = pending;
		void pending.then((db) => { if (!db && dbPromise === pending) dbPromise = null; });
		return pending;
	}

	/**
	 * Run a database operation, transparently reopening once if the browser
	 * silently closed the IndexedDB connection (e.g. during OS sleep or bfcache)
	 * and `db.transaction()` throws `InvalidStateError`.
	 * @template T
	 * @param {(db: IDBDatabase) => Promise<T>} fn
	 * @returns {Promise<T>}
	 */
	async function withDb(fn) {
		for (let attempt = 0; attempt < 2; attempt++) {
			const opened = open();
			const db = await opened;
			if (!db) throw new Error('[svelte-realtime] offline persistence unavailable');
			await cleanupPromise;
			try {
				return await fn(db);
			} catch (err) {
				if (attempt === 0 && /** @type {any} */ (err)?.name === 'InvalidStateError') {
					if (dbPromise === opened) {
						dbPromise = null;
						try { db.close(); } catch {}
					}
					continue;
				}
				throw err;
			}
		}
		throw new Error('[svelte-realtime] offline persistence unavailable');
	}

	/**
	 * Writes that wait for a transaction. What the queue writes in one go shares
	 * one, because an upload waits for it and it costs far more than a write in it.
	 * @type {Array<{ key: string, fn: (store: IDBObjectStore) => void, operation: string, resolve: (value?: any) => void, reject: (err: any) => void }>}
	 */
	let writes = [];
	/** @type {((write: any) => boolean) | null} Adds a write to the open transaction, if that still takes one. */
	let join = null;
	/** The newest write of each key that has not ended. */
	const newest = new Map();

	/**
	 * One write. Resolves once its transaction commits and rejects when the
	 * database cannot open or the transaction aborts: a request can succeed and
	 * its transaction still abort after it (a full quota does).
	 * @param {string} key
	 * @param {(store: IDBObjectStore) => void} fn
	 * @returns {Promise<void>}
	 */
	function commit(key, fn, operation) {
		return new Promise((resolve, reject) => {
			const write = { key, fn, operation, resolve, reject };
			newest.set(key, write);
			if (!writes.length && join?.(write)) return;
			if (writes.push(write) === 1) void startWrites(writes);
		});
	}
	/** Open a transaction for `list`. Until it is open, more can come in. */
	async function startWrites(list) {
		try {
			await withDb(async (db) => {
				const tx = db.transaction(STORE_NAME, 'readwrite');
				if (writes === list) writes = [];
				runWrites(tx, list);
			});
		} catch (err) {
			if (writes === list) writes = [];
			for (const write of list) endWrite(write, err);
		}
	}
	/** @param {any} write @param {any} [err] */
	function endWrite(write, err) {
		if (newest.get(write.key) === write) newest.delete(write.key);
		if (err === undefined) write.resolve(); else write.reject(err);
	}
	/** @param {IDBTransaction} tx @param {typeof writes} list */
	function runWrites(tx, list) {
		const store = tx.objectStore(STORE_NAME);
		/** @type {typeof writes} */
		const taken = [];
		let ended = false, timedOut = false;
		const fail = (write, err) => {
			_warnStorage(err, write.operation);
			endWrite(write, err || new Error('[svelte-realtime] offline store write aborted'));
		};
		const end = () => { ended = true; if (join === add) join = null; clearTimer(timer); };
		// A slow transaction is aborted, see commitDb.
		const timer = setTimer(() => {
			timedOut = true;
			try { tx.abort(); } catch {}
		}, STORAGE_TIMEOUT_MS);
		tx.oncomplete = () => {
			if (ended) return;
			end();
			for (const write of taken) endWrite(write);
		};
		tx.onabort = () => {
			if (ended) return;
			end();
			const err = tx.error || (timedOut ? new Error('database write timed out') : null);
			for (const write of taken) {
				// One of them can have failed the others, so each gets a try of its own,
				// unless a later write of its key has overtaken it.
				if (taken.length > 1 && !timedOut && newest.get(write.key) === write) void startWrites([write]);
				else fail(write, err);
			}
		};
		const add = (write) => {
			if (taken.length === MAX_WRITES) return false;
			try { write.fn(store); } catch (err) {
				// It takes writes until the code that opened it has run to its end.
				if (/** @type {any} */ (err)?.name === 'TransactionInactiveError' && join === add) { join = null; return false; }
				fail(write, err);
				return true;
			}
			taken.push(write);
			return true;
		};
		for (let i = 0; i < list.length; i++) {
			if (!add(list[i])) { void startWrites(list.slice(i)); break; }
		}
		if (!taken.length) return end();
		join = add;
		// Saying that no more follows spares the browser from asking, which a busy
		// page answers late.
		let seen = 0, quiet = 0;
		const close = () => {
			if (ended || join !== add) return;
			if (seen !== taken.length) { seen = taken.length; quiet = 0; }
			if (++quiet < 16) return void Promise.resolve().then(close);
			join = null;
			try { tx.commit?.(); } catch {}
		};
		close();
	}
	async function commitDb(db, fn, operation) {
		await new Promise((resolve, reject) => {
			let settled = false;
			let timedOut = false;
			let tx;
			const fail = err => {
				if (settled) return;
				settled = true; clearTimer(timer);
				_warnStorage(err, operation);
				reject(err || new Error('[svelte-realtime] offline store write aborted'));
			};
			// A slow transaction is aborted, and only its abort event rejects.
			// One that is already committing refuses the abort and may still
			// land, so it settles by its own complete or abort event: a write
			// is never reported failed and then found stored.
			const timer = setTimer(() => {
				timedOut = true;
				try { tx?.abort(); } catch {}
			}, STORAGE_TIMEOUT_MS);
			try {
				tx = db.transaction(STORE_NAME, 'readwrite');
				fn(tx.objectStore(STORE_NAME), tx);
				tx.oncomplete = () => {
					if (settled) return;
					settled = true; clearTimer(timer); resolve(undefined);
				};
				tx.onabort = () => fail(tx.error || (timedOut ? new Error('database write timed out') : null));
			} catch (err) { fail(err); }
		});
	}

	async function read(prefix, keysOnly = false, exact = false) {
		// Key-range scan over the prefix: [prefix, prefix + U+FFFF]. Keys are
		// ASCII-constructed by the queue, so the sentinel upper bound is safe.
		// An unavailable database is an unreadable queue, not an empty one:
		// a later reopen must never overwrite rows this scan did not see.
		return withDb((db) => readDb(db, prefix, keysOnly, exact));
	}
	async function readDb(db, prefix, keysOnly = false, exact = false) {
		return new Promise((resolve, reject) => {
			let settled = false;
			let tx;
			const fail = (err) => {
				if (settled) return;
				settled = true;
				clearTimer(timer);
				if (exact && _isOfflineRowKey(prefix)) health.unreadable.add(prefix);
				_warnStorage(err, 'read');
				reject(err || new Error('[svelte-realtime] offline store read failed'));
			};
			const timer = setTimer(() => {
				fail(new Error('database read timed out'));
				try { tx?.abort(); } catch {}
			}, STORAGE_TIMEOUT_MS);
			try {
				tx = db.transaction(STORE_NAME, 'readonly');
				const store = tx.objectStore(STORE_NAME);
				const range = exact ? null : IDBKeyRange.bound(prefix, prefix + '\uffff');
				const out = [];
				const req = exact ? store.get(prefix) : keysOnly ? store.getAllKeys(range) : store.openCursor(range);
				req.onsuccess = () => {
					if (settled) return;
					try {
						const result = req.result;
						if (exact || keysOnly) {
							if (exact) health.unreadable.delete(prefix);
							settled = true; clearTimer(timer); resolve(exact ? result : result.map(String)); return;
						}
						const cursor = result;
						if (cursor) {
							out.push({ key: String(cursor.key), value: cursor.value });
							cursor.continue();
						} else {
							settled = true;
							clearTimer(timer);
							resolve(out);
						}
					} catch (err) { fail(err); }
				};
				req.onerror = () => fail(req.error);
				tx.onabort = () => fail(tx.error);
			} catch (err) {
				fail(err);
			}
		});
	}
	/**
	 * The values of `keys`, which are sorted, with those of the keys between
	 * them. One that cannot be read fails them all.
	 * @param {IDBDatabase} db @param {string[]} keys @returns {Promise<Map<string, any>>}
	 */
	function readRangeDb(db, keys) {
		return new Promise((resolve, reject) => {
			const tx = db.transaction(STORE_NAME, 'readonly');
			const timer = setTimer(() => { reject(new Error('database read timed out')); try { tx.abort(); } catch {} }, STORAGE_TIMEOUT_MS);
			const store = tx.objectStore(STORE_NAME);
			const range = IDBKeyRange.bound(keys[0], keys[keys.length - 1]);
			const found = store.getAllKeys(range), values = store.getAll(range);
			tx.oncomplete = () => {
				clearTimer(timer);
				try { resolve(new Map(found.result.map((key, i) => [String(key), values.result[i]]))); } catch (err) { reject(err); }
			};
			tx.onabort = () => { clearTimer(timer); reject(tx.error); };
		});
	}
	/** @type {{ keys: string[], values: Promise<Map<string, any> | undefined> } | null} */
	let asking = null;
	/** One value. Those asked for together are read in one transaction. */
	async function readOne(key) {
		if (!asking) {
			/** @type {any} */
			const group = asking = { keys: [] };
			const start = () => { if (asking === group) asking = null; };
			group.values = withDb(async (db) => { start(); return group.keys.length > 1 ? readRangeDb(db, group.keys.sort()) : undefined; }).catch(start);
		}
		const group = asking;
		group.keys.push(key);
		const values = await group.values;
		// On its own if that failed, or if it came too late.
		if (!values?.has(key)) return read(key, false, true);
		health.unreadable.delete(key);
		return values.get(key);
	}
	async function deleteExpiredDb(db, key, at, retentionMs) {
		let removed = false;
		await commitDb(db, (store, tx) => {
			// The read and conditional deletion share one transaction, so another
			// tab cannot replace the row between its expiry check and deletion.
			const req = store.get(key);
			req.onerror = () => { health.unreadable.add(key); try { tx.abort(); } catch {} };
			req.onsuccess = () => {
				let expiry;
				try { expiry = _offlineExpiry(req.result, retentionMs); }
				catch { health.unreadable.add(key); try { tx.abort(); } catch {} return; }
				health.unreadable.delete(key);
				if (expiry <= at) {
					try { store.delete(key); removed = true; }
					catch { health.failedErasure = true; try { tx.abort(); } catch {} }
				}
			};
		}, 'delete');
		return removed;
	}

	/**
	 * Every listed value in one read-only transaction. A value that cannot be
	 * read is left out (a queue row is recorded unreadable) without failing
	 * the others.
	 * @returns {Promise<Map<string, any>>}
	 */
	function readValuesDb(db, keys) {
		return new Promise((resolve, reject) => {
			const values = new Map();
			let settled = false;
			let tx;
			const fail = (err) => {
				if (settled) return;
				settled = true; clearTimer(timer);
				_warnStorage(err, 'read');
				reject(err || new Error('[svelte-realtime] offline store read failed'));
			};
			const timer = setTimer(() => {
				fail(new Error('database read timed out'));
				try { tx?.abort(); } catch {}
			}, STORAGE_TIMEOUT_MS);
			try {
				tx = db.transaction(STORE_NAME, 'readonly');
				const store = tx.objectStore(STORE_NAME);
				for (const key of keys) {
					const req = store.get(key);
					req.onsuccess = () => { values.set(key, req.result); };
					req.onerror = (event) => {
						// Handled here: the transaction goes on reading the rest.
						event?.preventDefault?.();
						if (key.startsWith('q:')) health.unreadable.add(key);
					};
				}
				tx.oncomplete = () => {
					if (settled) return;
					settled = true; clearTimer(timer); resolve(values);
				};
				tx.onabort = () => fail(tx.error);
			} catch (err) { fail(err); }
		});
	}

	/**
	 * Open-time retention across every namespace: one keys-only scan, one
	 * read-only pass over the values, and a read-write transaction only when
	 * something is due. Rows of the queue that is being restored are left to it.
	 * That transaction checks each row again before
	 * deleting it, so a row another tab replaced meanwhile stays. Checkpoints
	 * expire with their namespace: one past its `expiresAt` goes once no
	 * queue row of that namespace remains, and one written before
	 * checkpoints carried an expiry gets one now.
	 */
	async function purgeExpired(db) {
		health.unreadable.clear();
		health.failedErasure = false;
		let queueKeys;
		let checkpointKeys;
		try {
			queueKeys = (await readDb(db, 'q:', true)).filter(_isOfflineRowKey);
			checkpointKeys = (await readDb(db, 'c:', true)).filter(key => key.length > 2);
		} catch (err) { health.failedErasure = true; throw err; }
		if (queueKeys.length === 0 && checkpointKeys.length === 0) return;
		try {
			const at = now();
			const values = await readValuesDb(db, [...queueKeys, ...checkpointKeys]);
			const dueRows = [];
			const live = new Set();
			for (const key of queueKeys) {
				const namespace = _namespaceOfRow(key);
				if (!restoredHere(namespace) && values.has(key) && _offlineExpiry(values.get(key), undefined) <= at) dueRows.push(key);
				else live.add(namespace);
			}
			const dueCheckpoints = checkpointKeys.filter(key => values.has(key) && _checkpointDue(values.get(key), at, live.has(key.slice(2))));
			if (dueRows.length === 0 && dueCheckpoints.length === 0) return;
			await commitDb(db, (store) => {
				for (const key of dueRows) {
					const req = store.get(key);
					req.onerror = (event) => { event?.preventDefault?.(); health.unreadable.add(key); };
					req.onsuccess = () => {
						let expiry;
						try { expiry = _offlineExpiry(req.result, undefined); }
						catch { health.unreadable.add(key); return; }
						if (expiry <= at) store.delete(key);
					};
				}
				for (const key of dueCheckpoints) {
					const namespace = key.slice(2);
					const prefix = 'q:' + namespace + ':';
					// A queue row written since the scan keeps its checkpoint.
					const rows = store.openKeyCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
					rows.onerror = (event) => { event?.preventDefault?.(); };
					rows.onsuccess = () => {
						const occupied = !!rows.result;
						const req = store.get(key);
						req.onerror = (event) => { event?.preventDefault?.(); };
						req.onsuccess = () => {
							const value = req.result;
							if (!_checkpointDue(value, at, occupied)) return;
							if (Number.isFinite(value?.expiresAt)) store.delete(key);
							else store.put({ ...value, expiresAt: at + DEFAULT_RETENTION_MS }, key);
						};
					};
				}
			}, 'delete');
		} catch { health.failedErasure = true; }
	}
	const store = {
		[_STORE_META]: meta,
		getAll(prefix) { noteScan(prefix); return read(prefix); },
		keys(prefix) { noteScan(prefix); return read(prefix, true); },
		get(key) { return readOne(key); },
		async deleteExpired(key, options) {
			return withDb((db) => deleteExpiredDb(db, key, options.now, options.retentionMs));
		},
		async put(key, value) {
			await commit(key, (store) => { store.put(value, key); }, 'write');
		},
		async delete(key) {
			// Settled once committed or failed; a failure is swallowed.
			await commit(key, (store) => { store.delete(key); }, 'delete').catch(() => {});
		},
		async clear(prefix) {
			await withDb((db) => commitDb(db, (store) => { store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff')); }, 'clear')).catch(() => {});
		}
	};
	return store;
}

/**
 * Resolve the configured `offline.persist` option to a store instance:
 * `true` picks IndexedDB when the environment has it (browser) and the
 * in-memory fallback otherwise (SSR renders import client modules; node
 * tests); a custom object is duck-typed as the store itself.
 * @param {boolean | OfflineStore} persist
 * @returns {OfflineStore}
 */
export function resolveOfflineStore(persist) {
	if (persist !== true) {
		if (!persist || typeof persist.getAll !== 'function' || typeof persist.put !== 'function' || typeof persist.delete !== 'function') {
			throw new Error('[svelte-realtime] offline.persist must be true or a store with getAll/put/delete/clear');
		}
		return persist;
	}
	return typeof indexedDB !== 'undefined' ? createIndexedDbStore() : createMemoryStore();
}
