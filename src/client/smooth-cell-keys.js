// @ts-check
import { monotonicNow } from '../client-runtime.js';

// A cell remove can also mean the entity moved to another subscribed cell.
// Retain the mapping across moves, up to one maximum-sized cell batch. Room
// ids are monotone, so old assignments can age out without aliasing new ones.
const MAX_KEYS = 65536;

/**
 * One resolver per channel. A fresh catalog replaces all previous assignments.
 * @param {{ subscribe: (fn: (event: any) => void) => () => void }} events
 * @param {() => void} resync
 */
export function cellKeys(events, resync) {
	/** @type {Map<number, string>} */
	const keys = new Map();
	/** @type {number[]} */
	const order = [];
	let cursor = 0;
	let prefix = '';
	let retryAt = 0;
	let destroyed = false;
	/** @type {(() => void) | undefined} */
	let stop;

	/** @param {number} id @param {string} key */
	function remember(id, key) {
		if (!Number.isSafeInteger(id) || id < 0 || typeof key !== 'string') return;
		if (!keys.has(id)) {
			if (order.length === MAX_KEYS) keys.delete(order[cursor]);
			order[cursor] = id;
			cursor = (cursor + 1) % MAX_KEYS;
		}
		keys.set(id, key);
	}

	/** @param {any} event */
	function receive(event) {
		if (!prefix || event?.event !== 'entity-keys') return;
		const { topic, data } = event;
		if (typeof topic !== 'string' || !topic.startsWith(prefix) ||
			topic.length === prefix.length || topic.lastIndexOf('#') !== prefix.length - 1 ||
			!Array.isArray(data?.keys)) return;
		for (const pair of data.keys) {
			if (Array.isArray(pair)) remember(pair[0], pair[1]);
		}
	}

	function clear() {
		prefix = '';
		keys.clear();
		order.length = cursor = 0;
	}

	return {
		/** @param {any} basis */
		sync(basis) {
			if (destroyed) return;
			clear();
			if ((basis?.cells !== 1 && basis?.cells !== true) || typeof basis.topic !== 'string' || !basis.topic) {
				stop?.();
				stop = undefined;
				return;
			}
			// Subscribe before enabling the topic so a store replay cannot
			// overwrite the fresh catalog with a previous connection's event.
			stop ??= events.subscribe(receive);
			prefix = '__smoothcell:' + basis.topic + '#';
			if (Array.isArray(basis.states)) {
				for (const state of basis.states) remember(state?.entityId, state?.key);
			}
		},
		/** @param {number} id */
		resolveEntityKey(id) {
			const key = keys.get(id);
			if (key !== undefined) return key;
			if (prefix) {
				const now = monotonicNow();
				if (now >= retryAt) {
					retryAt = now + 1000;
					resync();
				}
			}
			// Returning undefined would render the decimal id as a roster key.
			// Throwing makes the adapter discard the entire undecodable batch.
			throw new Error('Unknown Smooth cell entity id');
		},
		destroy() {
			destroyed = true;
			clear();
			stop?.();
			stop = undefined;
		}
	};
}
