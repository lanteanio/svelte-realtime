// @ts-check
// Merge kind `cursor`: the newest sample of each pointer.
import { sanitizeRowData } from '../shared/safe-assign.js';
import { createArrivals } from './stream-arrivals.js';
import { _ORDER_MARKS_MAX, _isOrdered } from './stream-order.js';

/**
 * Would `next` replace `prev` for the same cursor key when applied right after
 * it? Unordered samples always do; ordered ones when the same publisher sent a
 * newer one.
 * @param {any} prev @param {any} next
 */
function _sameCursorPublisher(prev, next) {
	const ordered = _isOrdered(prev);
	if (ordered !== _isOrdered(next)) return false;
	return !ordered || (prev._p === next._p && next._n > prev._n);
}

/** @param {any} core What a stream shows its parts, see `rows` in stream.js. */
export function __mergeCursor(core) {
	const { shape } = core;
	core.arrivals(createArrivals);
	/**
	 * Per-key marks for a cursor key's OTHER publishers. The held entry is its
	 * own publisher's newest sample, so a key needs marks here only once a
	 * second connection publishes under it (a reconnect, a second tab).
	 * Cleared on remove, set, and every snapshot.
	 * @type {Map<any, Map<string, number>>}
	 */
	const order = new Map();

	/**
	 * Admit a cursor sample against the entry held for its key, keeping the
	 * displaced publisher's mark when a different connection takes over.
	 * With one connection per peer, the common case, this is one comparison
	 * against the held entry and no map is touched.
	 * @param {any} held
	 * @param {any} data
	 * @returns {boolean} false when the sample is superseded
	 */
	function _admitCursor(held, data) {
		if (_isOrdered(data)) {
			if (held._p === data._p && typeof held._n === 'number') return data._n > held._n;
			const marks = order.get(data.key);
			if (marks !== undefined) {
				const seen = marks.get(data._p);
				if (seen !== undefined) {
					if (data._n <= seen) return false;
					// It becomes the held entry, which carries its mark.
					marks.delete(data._p);
				}
			}
		}
		if (_isOrdered(held) && held._p !== data._p) {
			let marks = order.get(data.key);
			if (marks === undefined) {
				marks = new Map();
				order.set(data.key, marks);
			} else if (marks.size >= _ORDER_MARKS_MAX - 1) {
				// The held entry is one of the remembered publishers.
				marks.delete(marks.keys().next().value);
			}
			marks.set(held._p, held._n);
		}
		return true;
	}

	/**
	 * Apply a cursor sample to the keyed array, keeping publisher order.
	 * @param {any[]} value
	 * @param {Map<any, number>} index
	 * @param {any} data
	 * @param {boolean} local
	 */
	function _writeCursorSample(value, index, data, local) {
		const idx = index.get(data.key);
		if (idx === undefined) {
			index.set(data.key, value.length);
			value.push(data);
		} else {
			if (!local && !_admitCursor(value[idx], data)) return false;
			value[idx] = data;
		}
		return true;
	}

	/** @type {Map<any, number> | null} */
	let slots = null;
	let indexed = 0;

	/**
	 * Preserve the first insertion position of each cursor key. Index the
	 * retained prefix once, so a full set of hot keys takes constant work
	 * per new sample. With row eviction only adjacent samples can combine.
	 * @param {any[]} batch
	 * @param {number[]} weights
	 */
	function _foldCursorBuffer(batch, weights) {
		const { max } = shape;
		slots ??= new Map();
		let kept = indexed;
		for (let i = kept; i < batch.length; i++) {
			const frame = batch[i];
			const whole = frame.event === 'set' || frame.event === 'refreshed';
			const key = whole ? undefined : frame.data?.key;
			const at = key === undefined ? undefined : slots.get(key);
			const replaces = at !== undefined && frame.event === 'update' &&
				_sameCursorPublisher(batch[at].data, frame.data);
			if (!core.collects(batch)) return;
			if (replaces) {
				core.early.weight -= weights[at];
				batch[at] = frame;
				weights[at] = weights[i];
			} else {
				if (whole || max) slots.clear();
				if (key !== undefined) {
					if (frame.event === 'update') slots.set(key, kept);
					else slots.delete(key);
				}
				batch[kept] = frame;
				weights[kept++] = weights[i];
			}
		}
		batch.length = weights.length = indexed = kept;
	}

	return {
		keyed: true,
		weighs: true,
		/** @param {any} value @param {any} index @param {string} event @param {any} data @param {boolean} local */
		merge(value, index, event, data, local) {
			if (event !== 'set' && (data == null || typeof data !== 'object' || data.key === undefined)) {
				core.warnMissingKey();
				return { value, replaced: false, modified: false };
			}
			if (!Array.isArray(value)) { value = []; index.clear(); }
			if (event === 'update') {
				if (!_writeCursorSample(value, index, data, local)) return { value, replaced: false, modified: false };
			} else if (event === 'remove') {
				if (!local) order.delete(data.key);
				const idx = index.get(data.key);
				if (idx !== undefined) {
					index.delete(data.key);
					const last = value.length - 1;
					if (idx < last) {
						const swapped = value[last];
						value[idx] = swapped;
						index.set(swapped.key, idx);
					}
					value.length = last;
				}
			} else if (event === 'set') {
				if (!local) order.clear();
				value = core.ownRows(data, index);
				return { value, replaced: true, modified: true };
			}
			const limited = shape.max && value.length > shape.max ? core.limitRows(value) : value;
			if (limited !== value) {
				core.rebuildIndexFn(limited, index);
				return { value: limited, replaced: true, modified: true };
			}
			return { value, replaced: false, modified: true };
		},
		/** @param {any[]} value @param {any} index @param {{ event: string, data: any }} envelope */
		frame(value, index, envelope) {
			if (shape.max || envelope.event !== 'update') return undefined;
			const data = sanitizeRowData(envelope.data);
			if (data == null || typeof data !== 'object' || data.key === undefined) { core.warnMissingKey(); return null; }
			return _writeCursorSample(value, index, data, false) ? false : null;
		},
		/** @param {any[]} batch @param {number} _i @param {number} _weight @param {number[] | null} weights */
		fold(batch, _i, _weight, weights) {
			if (weights) _foldCursorBuffer(batch, weights);
		},
		resetFold() {
			slots = null;
			indexed = 0;
		},
		clearMarks() { order.clear(); }
	};
}
