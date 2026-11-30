// @ts-check
//
// The size estimate bounds live events waiting for a stream's jitter deadline.

/** How much received payload, by `envelopeWeight`, one queue holds before it applies what it holds. */
export const WAITING_WEIGHT_MAX = 4 * 1024 * 1024;

/**
 * Approximate retained size of a payload, in bytes: string lengths, the
 * whole buffer behind binary data, plus a fixed charge for every value, key,
 * element and Map or Set entry. Nested objects wait on an explicit stack, so
 * depth costs no call stack. The walk stops once the total passes `budget`:
 * measuring never costs more than the budget it is checked against, and a
 * payload that refers back to itself ends there too, since every visit adds
 * to the total.
 * @param {unknown} value
 * @param {number} budget
 * @returns {number}
 */
function walk(value, budget) {
	if (typeof value === 'string') return 16 + value.length;
	if (value === null || typeof value !== 'object') return 16;
	let total = 16;
	// Objects met and charged, whose contents are not counted yet.
	/** @type {object[] | null} */
	let pending = null;
	/** @type {any} */
	let node = value;
	for (;;) {
		if (ArrayBuffer.isView(node)) {
			// A view keeps its whole buffer alive, not only the bytes it shows.
			total += node.buffer.byteLength;
		} else if (node instanceof ArrayBuffer) {
			total += node.byteLength;
		} else if (Array.isArray(node)) {
			for (let i = 0; i < node.length && total <= budget; i++) {
				const item = node[i];
				if (typeof item === 'string') total += 24 + item.length;
				else {
					total += 24;
					if (item !== null && typeof item === 'object') (pending === null ? (pending = []) : pending).push(item);
				}
			}
		} else if (node instanceof Map || node instanceof Set) {
			for (const entry of node) {
				if (total > budget) break;
				if (typeof entry === 'string') total += 24 + entry.length;
				else {
					total += 24;
					if (entry !== null && typeof entry === 'object') (pending === null ? (pending = []) : pending).push(entry);
				}
			}
		} else {
			for (const k in node) {
				if (total > budget) break;
				const item = node[k];
				if (typeof item === 'string') total += 24 + k.length + item.length;
				else {
					total += 24 + k.length;
					if (item !== null && typeof item === 'object') (pending === null ? (pending = []) : pending).push(item);
				}
			}
		}
		if (pending === null || pending.length === 0 || total > budget) return total;
		node = pending.pop();
	}
}

/**
 * The weight of one received envelope, counted up to just past `budget`: a
 * fixed charge for the envelope and its metadata plus the estimate of its
 * event name and payload. A payload that throws when read cannot be measured
 * and weighs Infinity.
 * @param {{ event?: unknown, data?: unknown }} envelope
 * @param {number} budget
 * @returns {number}
 */
export function envelopeWeight(envelope, budget) {
	try {
		const event = envelope.event;
		const head = 64 + (typeof event === 'string' ? event.length : walk(event, budget));
		return head + walk(envelope.data, budget - head);
	} catch {
		return Infinity;
	}
}
