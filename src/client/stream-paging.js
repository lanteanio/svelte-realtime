// @ts-check
// `loadMore()` of a stream: asks for the next page and puts it into the rows.
// The stream creates this part with the first page; `hasMore` and `cursor`
// belong to every answer and stay with the stream.
import { mergeKeyField, isStaleRow } from '../shared/merge.js';
import { sanitizeRowData, hasReservedKey } from '../shared/safe-assign.js';
import { now, setTimer } from '../client-runtime.js';
import { _conn, ensureListener } from './connection.js';
import { clientState, RpcError, _nextId, PendingEntry, pending } from './internal-state.js';
import { formatTimeout } from './rpc-error.js';
import { _managedRefAcquire, _sendManagedRelease, _orphanSubscribe } from './subscribe-release.js';
import { pageParts } from './stream-page-parts.js';

/** @param {any} core What a stream shows its parts, see `core` in stream.js. */
export function createPaging(core) {
	/** @type {{ generation: number } | null} The loadMore request in flight and the list it was asked for */
	let loadingMore = null;

	/**
	 * Apply one loadMore page to a (value, index) pair and return a fresh
	 * array reference (the index is rebuilt for it in place).
	 *
	 * For keyed merge strategies the page is deduped against the index
	 * first: an entry whose key is already present (typically received
	 * earlier as a live 'created' event and later re-served by the page
	 * slice) replaces the existing row in place instead of being
	 * concatenated. A blind concat would put the same key in the array
	 * twice, and a keyed {#each} throws each_key_duplicate on duplicates
	 * and aborts the render before the DOM commit. A page row supersedes
	 * a plain optimistic row carrying the same key (queue-mode overlays
	 * are instead protected by the caller routing the page to
	 * the server state and replaying the queue on top). `set` / `latest` keep
	 * plain concat (no key index exists to dedupe against).
	 *
	 * Keyless rows are ignored with a development warning. The configured max
	 * bounds paged data just as it bounds incoming live data.
	 *
	 * @param {any[]} value
	 * @param {Map<any, number>} index
	 * @param {any[]} page
	 * @param {any[] | null} [accepted] Rows accepted against the authoritative view.
	 * @returns {any[]}
	 */
	function appendPage(value, index, page, accepted = null) {
		const { merge, key, prepend, max, rowVersion } = core.shape;
		let base = value;
		let fresh = page;
		if (merge !== 'set' && merge !== 'latest') {
			const k = mergeKeyField(merge, key);
			/** @type {Map<any, number>} key -> position in `fresh`, so a page that repeats a key keeps only its last row */
			const pagePos = new Map();
			fresh = [];
			for (let item of page) {
				const kv = item != null && typeof item === 'object' ? item[k] : undefined;
				if (kv === undefined) {
					core.warnMissingKey();
					continue;
				}
				if (hasReservedKey(item)) item = sanitizeRowData(item);
				const existing = index.get(kv);
				if (existing !== undefined && merge === 'crud' && isStaleRow(rowVersion, item, base[existing])) continue;
				if (accepted) accepted.push(item);
				if (existing !== undefined) {
					// Copy before the first in-place write: `value` may be an
					// array the store has already emitted, or - after hydrate() -
					// the caller's own load() data, which must never be mutated.
					// Copy-on-first-write keeps the common no-overlap page free
					// of the extra copy (the concat below already allocates).
					if (base === value) base = value.slice();
					base[existing] = item;
					continue;
				}
				const seen = pagePos.get(kv);
				if (seen !== undefined) {
					if (merge === 'crud' && rowVersion && isStaleRow(rowVersion, item, fresh[seen])) continue;
					fresh[seen] = item;
					continue;
				}
				pagePos.set(kv, fresh.length);
				fresh.push(item);
			}
		}
		// For crud with prepend: true, live events arrive at the front so older
		// paginated rows attach at the tail. For latest (live appends at the tail)
		// and set, prepend: true places older pages at the front.
		const prependsPage = prepend && (merge === 'latest' || merge === 'set');
		const combined = prependsPage ? fresh.concat(base) : base.concat(fresh);
		// Expand the active window to cover explicitly paginated history whenever
		// the merge cap would otherwise discard fetched pages or evict newest items
		// (latest always has a finite default cap; crud with prepend: true trims
		// the tail where older pages attach). Resets to _configuredMax on full
		// snapshot, refreshed, or session reset.
		if ((merge === 'latest' || (merge === 'crud' && prepend)) && max > 0 && combined.length > max) {
			core.shape.max = combined.length;
		}
		const next = core.limitRows(combined);
		core.rebuildIndexFn(next, index);
		return next;
	}

	return {
		get loading() { return loadingMore !== null; },
		reset() { loadingMore = null; },

		/**
		 * Load the next page of data (cursor-based pagination).
		 * The server must return `{ data, hasMore, cursor }` for this to work.
		 *
		 * @param {any[]} extraArgs - Additional arguments passed to the server initFn
		 * @returns {Promise<boolean>} Whether more pages are available after this load
		 */
		async loadMore(extraArgs) {
			core.enterSession();
			if (core.hydratingPage && core.subscribers > 0 && await core.waitForAttach(true) === false) return false;
			if (loadingMore?.generation === core.pageGeneration || !core.hasMore || core.cursor == null) return false;
			if (clientState.terminated) {
				throw new RpcError('CONNECTION_CLOSED', 'Connection permanently closed');
			}
			ensureListener();
			const conn = _conn();
			let retries = 0;
			/** @returns {Promise<boolean>} */
			const request = () => new Promise((resolve, reject) => {
				const id = _nextId();
				const pageTopic = core.topic;
				const mine = loadingMore = { generation: core.pageGeneration };
				// The server subscribes the socket again for a page (the request
				// takes the stream path), so the page holds the stream's topic
				// until it is answered: a release in between stays off the wire.
				// A page the stream stops waiting for goes to an orphan record.
				const heldTopic = core.heldTopic;
				if (heldTopic) _managedRefAcquire(heldTopic);
				/** @type {import('./subscribe-release.js').SubscribeTicket} */
				const ticket = { request: null, state: 'done', topic: null };
				const _startTime = now();
				const timeout = core.timeout();
				const timer = setTimer(() => {
					_orphanSubscribe(id, ticket, heldTopic, false, timeout);
					if (loadingMore === mine) loadingMore = null;
					if (now() - _startTime > Math.max(90000, timeout * 3)) {
						reject(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
						return;
					}
					reject(new RpcError('TIMEOUT', `loadMore '${core.path}' timed out after ${formatTimeout(timeout)}`));
				}, timeout);

				// A cursor can expire on the server when the list is replaced.
				// Its refusal is as stale as a successful answer for the old page.
				function currentPage() {
					core.drainReceivedFrames();
					if (loadingMore !== mine) { resolve(false); return false; }
					if (mine.generation === core.pageGeneration) { loadingMore = null; return true; }
					// The snapshot with the new cursor can still be on its way.
					const attached = core.subscribers > 0 && core.phase === 'attaching' ? core.waitForAttach(true) : Promise.resolve();
					resolve(attached.then(ready => {
						if (ready === false || loadingMore !== mine || !core.hasMore || core.cursor == null) return false;
						if (retries++ === 3) throw new RpcError('OVERLOADED', `Stream '${core.path}' changed repeatedly during loadMore`);
						return request();
					}));
					return false;
				}

				pending.set(id, new PendingEntry(
					(response) => {
						// The topic the page subscribed: released unless a stream
						// still holds it (a page asked for after the stream let go
						// of its topic would otherwise keep the socket subscribed).
						if (typeof response.topic === 'string') {
							_managedRefAcquire(response.topic);
							_sendManagedRelease(response.topic);
						}
						if (heldTopic) _sendManagedRelease(heldTopic);
						if (!currentPage()) return;
						if (pageTopic && response.topic && response.topic !== pageTopic) {
							// A page can answer during the grace period, before a
							// fresh subscription has had a chance to change the topic.
							if (core.topic === pageTopic) core.leaveTopic();
							resolve(false);
							return;
						}
						const page = response.data;
						const model = core.edits?.page(page, appendPage);
						core.setPage(response.hasMore ?? false, response.cursor ?? null);

						if (core.edits?.queued) {
							core.edits.queuedPage(page, model, appendPage);
							resolve(core.hasMore);
							return;
						}

						if (model) {
							core.view.value = model.value;
							core.rebuildIndex();
						} else if (Array.isArray(response.data) && Array.isArray(core.view.value)) {
							core.view.value = appendPage(core.view.value, core.view.index, page);
						} else if (response.data !== undefined) {
							core.view.value = core.prepareAndIndex(response.data, core.view.index);
						}

						core.store.set(core.view.value);
						resolve(core.hasMore);
					},
					(err) => {
						// A disconnect may have left the request in the adapter's
						// send queue, which goes out on the next open.
						if (err && err.code === 'DISCONNECTED') _orphanSubscribe(id, ticket, heldTopic, true, core.timeout());
						else if (heldTopic) _sendManagedRelease(heldTopic);
						if (err?.code !== 'DISCONNECTED' && err?.code !== 'CONNECTION_CLOSED' && !currentPage()) return;
						if (loadingMore === mine) loadingMore = null;
						reject(err instanceof RpcError ? err : new RpcError('LOAD_MORE_ERROR', err?.message || 'Load more failed'));
					},
					timer,
					false,
					false,
					true,
					null,
					null
				));

				conn.sendQueued({
					rpc: core.path,
					id,
					args: [...(core.args || []), ...extraArgs],
					stream: true,
					cursor: core.cursor
				});
			});
			return request();
		}
	};
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addPaging() { pageParts.paging = createPaging; }
