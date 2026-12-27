// @ts-check
import { _watchedTopics } from './state.js';
import { changesRows, isPage, mergeEvents } from '../shared/merge.js';

/** The limits of what a client keeps while its first answer is due. */
const _EVENTS_MAX = 1024;
const _BYTES_MAX = 4 * 1024 * 1024;

/** @type {Map<string, Set<ReloadEvents>>} */
const _running = new Map();
let _isOwnReload = false;
/** Whether the list that goes out comes from another server. */
let _isReceived = false;

/** The events of a topic from the start of a reload on, as they went out. */
export class ReloadEvents {
	#topic;
	/** @type {{ event: string, json: string, seq?: number }[]} */
	#kept = [];
	#bytes = 0;
	#hasDropped = false;
	/** The application or another server replaced the whole list meanwhile. */
	replaced = false;

	/** @param {string} topic */
	constructor(topic) {
		this.#topic = topic;
		let set = _running.get(topic);
		if (!set) _running.set(topic, set = new Set());
		set.add(this);
		_watchedTopics.add(topic);
	}

	/** Whether the loader can have missed something. @param {string} merge */
	hasChanges(merge) {
		return this.replaced || this.#hasDropped || this.#kept.some(({ event }) => changesRows(event, merge));
	}

	/** @param {string} event @param {string | undefined} json Nothing for a list that another server sent @param {number} [seq] */
	add(event, json, seq) {
		if (event === 'refreshed') this.replaced = true;
		if (json !== undefined) {
			this.#kept.push({ event, json, seq });
			this.#bytes += json.length;
			while (this.#kept.length > _EVENTS_MAX || this.#bytes > _BYTES_MAX) {
				this.#bytes -= /** @type {any} */ (this.#kept.shift()).json.length;
				this.#hasDropped = true;
			}
		}
	}

	/** Start over, and return a function that puts the events so far back in front. */
	restart() {
		const { replaced } = this;
		const kept = this.#kept;
		this.replaced = false;
		this.#kept = [];
		this.#bytes = 0;
		return () => {
			const later = this.#kept;
			this.replaced ||= replaced;
			this.#kept = [];
			this.#bytes = 0;
			for (const { event, json, seq } of kept.concat(later)) this.add(event, json, seq);
		};
	}

	/** Whether an event with a number after `after` and before `seq` did not come by here. @param {number} after @param {number} seq */
	misses(after, seq) {
		const seen = new Set();
		for (const kept of this.#kept) if (/** @type {number} */ (kept.seq) > after && /** @type {number} */ (kept.seq) < seq) seen.add(kept.seq);
		return seen.size < seq - after - 1;
	}

	/**
	 * The list of a loader, or its page, with the events on top. A list that the
	 * application published is newer than what the loader has read. Clients put
	 * numbered events in their order, and those after `seq` on top of this list.
	 * @param {any} value @param {any} options The options of the stream
	 * @param {number} [seq] The number of the list
	 * @param {{ event: string, data: any, seq: number }[]} [stored] Events before `seq` that may not have come by here
	 * @returns {any}
	 */
	putOn(value, options, seq, stored = []) {
		let events = this.#kept;
		if (seq !== undefined) {
			events = events.filter(kept => !(/** @type {number} */ (kept.seq) > seq));
			const seen = new Set(events.map(kept => kept.seq));
			const numbered = events.filter(kept => kept.seq !== undefined)
				.concat(stored.filter(entry => !seen.has(entry.seq)).map(entry => ({ event: entry.event, json: JSON.stringify(entry.data ?? null), seq: entry.seq })))
				.sort((a, b) => /** @type {number} */ (a.seq) - /** @type {number} */ (b.seq));
			events = events.map(kept => kept.seq === undefined ? kept : /** @type {any} */ (numbered.shift())).concat(numbered);
		}
		const list = events.findLastIndex(({ event }) => event === 'refreshed');
		if (list !== -1) value = JSON.parse(events[list].json);
		events = events.slice(list + 1);
		return isPage(value) ? { data: mergeEvents(value.data, events, options), hasMore: value.hasMore, cursor: value.cursor } : mergeEvents(value, events, options);
	}

	/** @param {(topic: string) => void} forget Forgets a topic without other watchers */
	end(forget) {
		const set = _running.get(this.#topic);
		set?.delete(this);
		if (set?.size === 0) {
			_running.delete(this.#topic);
			forget(this.#topic);
		}
	}
}

/** @param {string} topic */
export const _isReloading = topic => _running.has(topic);

/**
 * Broadcast the result of a reload. A reload that its publication triggers, or
 * that runs next to it for another stream, still has its own reason to finish.
 * @param {() => void} send
 */
export function _publishRows(send) {
	_isOwnReload = true;
	try { send(); } finally { _isOwnReload = false; }
}

/**
 * Note a list from another server. It can be the result of a reload there, and
 * older than the reason for the one here.
 * @param {() => void} note
 */
export function _receiveList(note) {
	_isReceived = true;
	try { note(); } finally { _isReceived = false; }
}

/** An event went out to the viewers of this server. @param {string} topic @param {string} event @param {any} data @param {any} [options] */
export function _noteReloadEvent(topic, event, data, options) {
	const reloads = _running.get(topic);
	if (!reloads || (_isOwnReload && event === 'refreshed')) return;
	let json;
	// The adapter could not have sent it either.
	try { json = JSON.stringify(data); } catch { return; }
	const seq = options?.options?.seq ?? options?.seq;
	if (event === 'refreshed' && _isReceived) json = undefined;
	for (const reload of reloads) reload.add(event, json, Number.isSafeInteger(seq) ? seq : undefined);
}
