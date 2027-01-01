// @ts-check
// Merge kind `latest`: the newest events, as many as `max`.
import { createArrivals } from './stream-arrivals.js';

/** @param {any} core What a stream shows its parts, see `rows` in stream.js. */
export function __mergeLatest(core) {
	const { shape } = core;
	core.arrivals(createArrivals);
	/** Oldest entry of the pending browser display once it is a ring. */
	let head = 0;

	return {
		keyed: false,
		weighs: true,
		/** @param {any} value @param {any} _index @param {string} _event @param {any} data */
		merge(value, _index, _event, data) {
			if (!Array.isArray(value)) value = [];
			const { max } = shape;
			const replaced = max > 0 && value.length >= max;
			if (replaced) value = value.slice(value.length - max + 1);
			value.push(data);
			return { value, replaced, modified: true };
		},
		/** @param {any[]} value @param {any} _index @param {{ event: string, data: any }} envelope */
		frame(value, _index, envelope) {
			const { max } = shape;
			if (envelope.event === 'refreshed' || !(max > 0)) return undefined;
			if (value.length + 1 <= max) {
				value.push(envelope.data);
				return false;
			}
			if (value.length !== max) return undefined;
			// Only the pending display sees this ring. Each replacement
			// immediately releases the oldest data without copying max rows.
			value[head] = envelope.data;
			if (++head === max) head = 0;
			return false;
		},
		/** @param {any} value */
		publish: (value) => head === 0 ? value : value.slice(head).concat(value.slice(0, head)),
		dropFrame() { head = 0; },
		/** Early frames beyond `max` cannot be shown any more. @param {any[]} batch @param {number} _i @param {number} _weight @param {number[] | null} weights */
		fold(batch, _i, _weight, weights) {
			const { max } = shape;
			if (!weights || !(max > 0) || batch.length <= max) return;
			const count = batch.length - max;
			for (let j = 0; j < count; j++) core.early.weight -= weights[j];
			weights.splice(0, count);
			batch.splice(0, count);
		}
	};
}
