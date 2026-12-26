// @ts-check

const _MAX_SAFE_RANK = 9007199254740000;

/**
 * Order-preserving key-to-position index for CRUD streams.
 * Assigns each inserted row a strictly increasing (append) or decreasing (prepend)
 * integer rank stored in a parallel Float64Array, while `map` stores `key -> rank`.
 * Deleting or evicting rows shifts the flat typed rank array via native memmove
 * (`copyWithin`) without touching `map`, eliminating O(N) hash-table reindexing.
 * Lookups resolve in O(1) when the rank range is contiguous, and O(log N) binary
 * search otherwise.
 */
export class CrudIndex {
	/** @param {number} [capacity] @param {Map<any, number> | null} [map] */
	constructor(capacity = 16, map = null) {
		/** @type {Map<any, number>} */
		this.map = map ?? new Map();
		/** @type {Float64Array} */
		this.ranks = new Float64Array(capacity);
		this.len = 0;
		this.minRank = 0;
		this.maxRank = -1;
		this.hasDuplicates = false;
		this.hasMissing = false;
	}

	get size() {
		return this.map.size;
	}

	/** @param {any} k */
	has(k) {
		return this.map.has(k);
	}

	/** @param {any} k @returns {number | undefined} */
	get(k) {
		const rank = this.map.get(k);
		if (rank === undefined) return undefined;
		const len = this.len;
		if (len === 0 || rank < this.minRank || rank > this.maxRank) return undefined;
		if (len === this.maxRank - this.minRank + 1) return rank - this.minRank;
		const ranks = this.ranks;
		let lo = 0;
		let hi = len - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const v = ranks[mid];
			if (v < rank) lo = mid + 1;
			else if (v > rank) hi = mid - 1;
			else return mid;
		}
		return undefined;
	}

	clear() {
		this.map.clear();
		if (this.ranks.length > 256) this.ranks = new Float64Array(16);
		this.len = 0;
		this.minRank = 0;
		this.maxRank = -1;
		this.hasDuplicates = false;
		this.hasMissing = false;
	}

	_grow() {
		const next = new Float64Array(this.ranks.length * 2);
		next.set(this.ranks);
		this.ranks = next;
	}

	/** @param {any} rows @param {string} keyField @returns {number} 1 when a row misses its key, plus 2 when a key repeats */
	rebuild(rows, keyField) {
		this.map.clear();
		this.hasDuplicates = false;
		this.hasMissing = false;
		const n = Array.isArray(rows) ? rows.length : 0;
		if (this.ranks.length < n) {
			let cap = 16;
			while (cap < n) cap *= 2;
			this.ranks = new Float64Array(cap);
		}
		const ranks = this.ranks;
		for (let i = 0; i < n; i++) {
			ranks[i] = i;
			const item = rows[i];
			if (item != null && typeof item === 'object' && item[keyField] !== undefined) {
				const k = item[keyField];
				if (this.map.has(k)) this.hasDuplicates = true;
				this.map.set(k, i);
			} else {
				this.hasMissing = true;
			}
		}
		this.len = n;
		this.minRank = 0;
		this.maxRank = n - 1;
		return (this.hasMissing ? 1 : 0) + (this.hasDuplicates ? 2 : 0);
	}

	/** @param {any} k @param {any[]} rows @param {string} keyField */
	pushKey(k, rows, keyField) {
		if (this.maxRank >= _MAX_SAFE_RANK) {
			this.rebuild(rows, keyField);
			return;
		}
		const len = this.len;
		if (len === this.ranks.length) this._grow();
		const r = len === 0 ? (this.minRank = 0, this.maxRank = 0) : ++this.maxRank;
		this.ranks[len] = r;
		this.len = len + 1;
		this.map.set(k, r);
	}

	/** @param {any} k @param {any[]} rows @param {string} keyField */
	unshiftKey(k, rows, keyField) {
		if (this.minRank <= -_MAX_SAFE_RANK) {
			this.rebuild(rows, keyField);
			return;
		}
		const len = this.len;
		if (len === this.ranks.length) this._grow();
		const r = len === 0 ? (this.minRank = 0, this.maxRank = 0) : --this.minRank;
		if (len > 0) this.ranks.copyWithin(1, 0, len);
		this.ranks[0] = r;
		this.len = len + 1;
		this.map.set(k, r);
	}

	/** @param {number} idx @param {any} k */
	removeAt(idx, k) {
		this.map.delete(k);
		const last = this.len - 1;
		if (idx < last) this.ranks.copyWithin(idx, idx + 1, this.len);
		this.len = last;
		if (last === 0) {
			this.minRank = 0;
			this.maxRank = -1;
		} else {
			this.minRank = this.ranks[0];
			this.maxRank = this.ranks[last - 1];
		}
	}

	/** @param {number} count */
	dropFront(count) {
		const rem = this.len - count;
		if (rem > 0) {
			this.ranks.copyWithin(0, count, this.len);
			this.len = rem;
			this.minRank = this.ranks[0];
			this.maxRank = this.ranks[rem - 1];
		} else {
			this.len = 0;
			this.minRank = 0;
			this.maxRank = -1;
		}
	}

	/** @param {number} maxLen */
	truncate(maxLen) {
		this.len = maxLen;
		if (maxLen === 0) {
			this.minRank = 0;
			this.maxRank = -1;
		} else {
			this.minRank = this.ranks[0];
			this.maxRank = this.ranks[maxLen - 1];
		}
	}

	/** @param {any[]} value @param {number} first @param {number} count */
	compact(value, first, count) {
		const ranks = this.ranks;
		const n = value.length;
		if (count === 1) {
			value.splice(first, 1);
			const last = n - 1;
			if (first < last) ranks.copyWithin(first, first + 1, n);
			this.len = last;
			if (last === 0) {
				this.minRank = 0;
				this.maxRank = -1;
			} else {
				this.minRank = ranks[0];
				this.maxRank = ranks[last - 1];
			}
			return;
		}
		let w = first;
		for (let i = first + 1; i < n; i++) {
			const row = value[i];
			if (row === null) continue;
			value[w] = row;
			ranks[w++] = ranks[i];
		}
		value.length = w;
		this.len = w;
		if (w === 0) {
			this.minRank = 0;
			this.maxRank = -1;
		} else {
			this.minRank = ranks[0];
			this.maxRank = ranks[w - 1];
		}
	}
}
