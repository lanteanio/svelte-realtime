// @ts-check
// Merge kind `set`: one whole value.
import { createArrivals } from './stream-arrivals.js';

export function __mergeSet(/** @type {any} */ core) {
	core.arrivals(createArrivals);
	return {
		keyed: false,
		/** @param {any} value @param {any} _index @param {string} _event @param {any} data */
		merge(value, _index, _event, data) {
			if (data === value) return { value, replaced: true, modified: false };
			value = data;
			return { value, replaced: true, modified: true };
		},
		/** Only the last early frame counts. @param {any[]} batch @param {number} i @param {number} weight */
		fold(batch, i, weight) {
			if (batch.length !== i + 1) return;
			core.early.weight = weight;
			batch[0] = batch[i];
			batch.length = 1;
		}
	};
}
