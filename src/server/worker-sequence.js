// @ts-check
import { workerData } from 'node:worker_threads';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { LiveError } from './live-error.js';

/** Whether the adapter runs several worker threads. Fixed for the life of a worker. */
export const _multiWorker = Number.isInteger(workerData?.totalWorkers) && workerData.totalWorkers > 1;

/**
 * Whether the connections are spread over several of them. An adapter that
 * does not report the I/O workers on their own reports all its workers.
 */
export const _severalIoWorkers = Number.isInteger(workerData?.ioWorkers) ? workerData.ioWorkers > 1 : _multiWorker;

/** The options of an event without any. */
const PLAIN_OPTIONS = Object.freeze({ seq: false });

let reported = false;

/** Tell once per worker that numbers stay behind here. */
export function _reportUnrelayedSequence() {
	if (reported) return;
	reported = true;
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.publish', event: 'publish.sequence.unrelayed',
		severity: 'warn', dataClass: 'operational',
		message: 'The relay between worker threads cannot carry the number of an event. Every page gets the event without it, and loads its stream again after a reconnect. Numbers need realtime({ bus }), and with it either a number of your own for each event or a replay store that all workers share.'
	});
}

/** On the options of a stream the framework orders by itself. */
export const ORDERED = Symbol('svelte-realtime.ordered');

let unordered = false;

/**
 * Tell once per worker, when a stream is declared, that events of two workers
 * can reach a page in the wrong order and the last one stays. A bus does not
 * change that.
 * @param {string} merge @param {any} options
 */
export function _reportUnorderedStream(merge, options) {
	if (!_multiWorker || unordered || (merge !== 'set' && (merge !== 'crud' || options?.rowVersion))) return;
	unordered = true;
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.publish', event: 'publish.order.unrelayed',
		severity: 'warn', dataClass: 'operational',
		message: 'If two workers change the same value at the same moment, a page can keep the older one until it loads the stream again. This server has a stream with merge set, such as a live.flag, or with merge crud and no rowVersion, where that can happen.',
		attributes: { merge }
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
	if (options == null) return PLAIN_OPTIONS;
	const { seq, relay } = options;
	if (seq === false || seq === null) return options;
	if (seq === true) _reportUnrelayedSequence();
	else if (seq !== undefined) {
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
