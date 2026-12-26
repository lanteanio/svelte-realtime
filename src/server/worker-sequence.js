// @ts-check
import { workerData } from 'node:worker_threads';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { LiveError } from './live-error.js';

/** Whether the adapter runs several worker threads. Fixed for the life of a worker. */
export const _multiWorker = Number.isInteger(workerData?.totalWorkers) && workerData.totalWorkers > 1;

/** The options of an event without any, which saves `_relayingPublish` a copy. */
export const _PLAIN_OPTIONS = _multiWorker ? Object.freeze({ seq: false }) : undefined;

let reported = false;

/** Tell once per worker that numbers stay behind here. */
export function _reportUnrelayedSequence() {
	if (reported) return;
	reported = true;
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.publish', event: 'publish.sequence.unrelayed',
		severity: 'warn', dataClass: 'operational',
		message: 'The relay between worker threads cannot carry the number of an event. Every page gets the event without it, and loads its stream again after a reconnect. Set realtime({ bus }) and a replay store that all workers share to keep the numbers.'
	});
}

/**
 * What an event may tell the adapter with several workers. Each worker counts
 * on its own and their relay keeps no common order, so the adapter refuses a
 * number there, after the handler has done its work. The event goes out
 * without one instead. A bus or another source that reaches every worker
 * itself says `relay: false` and keeps its number.
 * @param {any} options
 */
function relayOptions(options) {
	if (options == null) return _PLAIN_OPTIONS;
	const { seq, relay } = options;
	if (seq === false || seq === null) return options;
	if (seq !== undefined && seq !== true) {
		if (!((typeof seq === 'number' || typeof seq === 'bigint') && seq >= 1 && Number.isSafeInteger(Number(seq)))) {
			throw new LiveError('VALIDATION', 'The seq of a publish must be true, false, null or a whole number from 1 to ' + Number.MAX_SAFE_INTEGER);
		}
		if (relay === false) return options;
		_reportUnrelayedSequence();
	}
	return { ...options, seq: false };
}

/**
 * The adapter's `publish`, `publishBatched` or `batch` for a worker among
 * several, or the same function on a single one.
 * @template {(...args: any[]) => any} T
 * @param {T} publish @param {boolean} [list]
 * @returns {T}
 */
export function _relayingPublish(publish, list = false) {
	if (!_multiWorker) return publish;
	return /** @type {any} */ (list
		? (/** @type {any} */ messages, /** @type {any} */ options) => publish(relayEntries(messages), options)
		: (/** @type {any} */ topic, /** @type {any} */ event, /** @type {any} */ data, /** @type {any} */ options) => publish(topic, event, data, relayOptions(options)));
}

/** @param {any} messages */
function relayEntries(messages) {
	if (!Array.isArray(messages)) return messages;
	let out = messages;
	for (let i = 0; i < messages.length; i++) {
		const entry = messages[i];
		// The adapter refuses anything else itself.
		if (entry === null || typeof entry !== 'object') continue;
		const options = relayOptions(entry.options);
		if (options === entry.options) continue;
		if (out === messages) out = messages.slice();
		out[i] = { ...entry, options };
	}
	return out;
}
