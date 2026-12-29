/**
 * The document that `validate` reads. It merges deleted items in one pass, as
 * the documents of svelte-adapter-uws do. The adapter does not export this
 * file (src/plugins/crdt/merge.js), so it is here a second time. Keep both the
 * same.
 */

import * as Y from 'yjs';

/**
 * From how many items on a delete is merged in one pass. Yjs merges from right
 * to left and moves everything behind each merged item, once per item, so a
 * delete over a list built in small pieces costs the square of its items:
 * seconds for a hundred thousand.
 */
const WIDE_DELETE_ITEMS = 1024;

/** Yjs copies the values on both sides of a merge, so a long row of them would cost its square. */
const VALUES_AT_ONCE = 256;

/** Whether an item holds plain array values. @param {Y.Item['content'] | undefined} content */
function isValues(content) {
	return content instanceof Y.ContentAny || content instanceof Y.ContentJSON;
}

/**
 * Merge the deleted structs of one client with the deleted ones beside them.
 * @param {Y.Doc['store']} store
 * @param {number} client
 * @param {number} values how long a row of values may get, 0 to leave them out
 */
function mergeDeletedOf(store, client, values) {
	const out = [];
	for (const st of /** @type {any[]} */ (store.clients.get(client))) {
		const left = out.at(-1);
		if (left?.deleted && st.deleted && left.constructor === st.constructor && (left.length < values || !isValues(st.content)) && left.mergeWith(st)) {
			if (st instanceof Y.Item && st.parentSub !== null && st.parent._map.get(st.parentSub) === st) st.parent._map.set(st.parentSub, left);
		} else out.push(st);
	}
	store.clients.set(client, out);
}

/**
 * A document that merges what a transaction deleted in one pass when that is a
 * lot. Observers, undo managers and the cleanup of formats still read deleted
 * content, and Yjs has no event after the last of them. What it does next is to
 * look whether `gc` is on.
 *
 * This relies on the order in `cleanupTransactions` of Yjs 13.6
 * (src/utils/Transaction.js, lines 261 to 356 in 13.6.31): it sorts the delete
 * set, calls the observers, emits `afterTransaction`, calls
 * `cleanupYTextAfterTransaction`, reads `doc.gc` once, and then merges the
 * delete set and `_mergeStructs`. If a version stops reading `gc` there, deletes
 * are slow again and nothing else changes.
 */
export class MergingDoc extends Y.Doc {
	/** @param {any} name @param {any} args */
	emit(name, args) {
		try {
			super.emit(name, args);
		} finally {
			if (name === 'afterTransaction') this._observed = args[0];
		}
	}

	set gc(on) {
		this._gc = on;
		/** The transaction whose observers have all run. @type {any} */
		this._observed = null;
	}

	get gc() {
		const transaction = this._observed;
		// During format cleanup a nested transaction can still read the deleted text.
		if (transaction && this._transaction === null) {
			this._observed = null;
			const { store } = this, { deleteSet, _mergeStructs } = transaction;
			// Yjs merges what a deleted container had lost before one by one as well.
			let items = _mergeStructs.length;
			for (const [client, ranges] of deleteSet.clients) {
				const structs = /** @type {any} */ (store.clients.get(client));
				for (const { clock, len } of ranges) items += len > 1 ? Y.findIndexSS(structs, clock + len - 1) - Y.findIndexSS(structs, clock) + 1 : 1;
			}
			if (items > WIDE_DELETE_ITEMS) {
				const clients = new Map(deleteSet.clients);
				if (this._gc) {
					// Yjs lets the content go, without a merge of its own.
					clients.forEach = () => {};
					Y.tryGc(/** @type {any} */ ({ clients }), store, this.gcFilter);
				}
				for (const client of new Set([...clients.keys(), ..._mergeStructs.map((/** @type {any} */ st) => st.id.client)])) mergeDeletedOf(store, client, VALUES_AT_ONCE);
				return false;
			}
		}
		return this._gc;
	}
}
