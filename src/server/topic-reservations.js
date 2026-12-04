// @ts-check

/** Maximum distinct names per worker for each exact-topic registry. */
export const EXACT_TOPIC_LIMIT = 10_000;

/**
 * Reserve exact metadata before an asynchronous subscribe. Successful
 * admissions retain the name for replay and redaction after disconnect.
 * Concurrent attempts share a slot; a name that was never admitted can be
 * released once its last attempt settles.
 * @param {number} limit
 */
export function createTopicReservations(limit) {
	/** @type {Map<string, { pending: number, retained: boolean }>} */
	const entries = new Map();
	return {
		/** @param {string} topic */
		reserve(topic) {
			let entry = entries.get(topic);
			if (!entry) {
				if (entries.size >= limit) return false;
				entry = { pending: 0, retained: false };
				entries.set(topic, entry);
			}
			entry.pending++;
			return (/** @type {boolean} */ admitted) => {
				entry.retained ||= admitted;
				if (--entry.pending === 0 && !entry.retained && entries.get(topic) === entry) entries.delete(topic);
			};
		},
		/** @param {string} topic */
		retained: (topic) => entries.get(topic)?.retained === true,
		clear: () => entries.clear()
	};
}
