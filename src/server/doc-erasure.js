// @ts-check
import { createHash } from 'node:crypto';
import { setTimer, clearTimer, wallEpoch } from '../shared/runtime.js';

// When documents were erased. An open page keeps a copy of its document and
// uploads what the server lacks each time it connects, so a page from before
// an erasure would bring the content back. Every sync answer therefore names
// a time, the page sends the last one back, and one from before the erasure is
// refused.

/**
 * `at` names the last erasure. `all` is that of the last one that reaches every
 * worker and has the same name on each. Pages that synced before `until` can
 * hold the old content: a worker may have dropped it later.
 * @typedef {{ at: number, all: number, until: number }} DocErasure
 */

/** Clocks of servers differ, and a page can sync just before the replica is dropped. */
const MARGIN_MS = 60_000;
const MAX_ERASURES = 50_000;
/** How long a sync waits for an erasure of its document or for the shared store. */
const WAIT_MS = 5_000;

/** By digest of the document name, the oldest first. @type {Map<string, DocErasure>} */
const erasures = new Map();
/** A forgotten erasure counts for every document, so that none is forgotten silently. */
let floor = 0;
/** Keeps the erasures for all workers of a cluster erasure. @type {any} */
let shared = null;
/** Documents that an erasure is working on in this process. @type {Map<string, Set<Promise<void>>>} */
const running = new Map();

/** @param {string} name */
const digest = (name) => createHash('sha256').update('document-erasure:' + name).digest('base64url');

/**
 * A later erasure always ends later too, also when the clock of the server
 * that asked for the one before was ahead: pages that synced in between hold
 * what it erases.
 * @param {string} key @param {DocErasure} erasure
 */
function remember(key, { at, all, until }) {
	const known = erasures.get(key) ?? { at: 0, all: 0, until: 0 };
	erasures.delete(key);
	erasures.set(key, { at: Math.max(at, known.at), all: Math.max(all, known.all), until: Math.max(until, at > known.at ? known.until + 1 : known.until) });
	if (erasures.size <= MAX_ERASURES) return;
	const [oldest, forgotten] = /** @type {[string, DocErasure]} */ (erasures.entries().next().value);
	erasures.delete(oldest);
	// The shared store has the others.
	if (!shared || forgotten.at !== forgotten.all) floor = Math.max(floor, forgotten.until);
}

/** The last erasure of a document that this worker knows of, with times 0 for none. @param {string} name @returns {DocErasure} */
export function lastErasure(name) {
	return (erasures.size > 0 && erasures.get(digest(name))) || { at: 0, all: 0, until: floor };
}

/** Use a cluster erasure store that keeps the erasures of documents. @param {any} store */
export function shareDocErasures(store) {
	shared = typeof store?.markErased === 'function' && typeof store.erasure === 'function' ? store : null;
}

/** Whether other workers can know of an erasure that this one has not heard of. */
export const sharesDocErasures = () => shared !== null;

/**
 * Remember an erasure before the replicas go. Rejects when the shared store does not confirm it.
 * @param {string[]} names
 * @param {number} [requested] when every worker was asked to do it, omitted for an erasure of this worker alone
 */
export async function markDocsErased(names, requested) {
	const untilFrom = (/** @type {number} */ at) => Math.max(at + MARGIN_MS, wallEpoch());
	if (requested === undefined) {
		for (const name of names) {
			const at = nextAfter(name);
			remember(digest(name), { at, all: 0, until: untilFrom(at) });
		}
		return;
	}
	const keys = names.map(digest), until = untilFrom(requested);
	for (const key of keys) remember(key, { at: requested, all: requested, until });
	if (shared && keys.length > 0 && await shared.markErased(keys, { at: requested, until }) !== true) throw new Error('Document erasure was not recorded');
}

/** A time for a new erasure, later than the last one. @param {string} name */
const nextAfter = (name) => Math.max(wallEpoch(), lastErasure(name).at + 1);

/** One time for an erasure of these documents on every worker. @param {string[]} names */
export async function newErasureTime(names) {
	if (shared) await Promise.all(names.map(learnDocErasure));
	return names.reduce((at, name) => Math.max(at, nextAfter(name)), wallEpoch());
}

/** Resolves with undefined when `work` takes too long. @template T @param {Promise<T>} work @returns {Promise<T | undefined>} */
async function inTime(work) {
	let timer;
	const late = new Promise(resolve => { timer = setTimer(resolve, WAIT_MS); });
	try { return await Promise.race([work, late]); }
	finally { clearTimer(timer); }
}

/** Ask the shared store. This worker may have started after the erasure. @param {string} name */
export async function learnDocErasure(name) {
	const key = digest(name);
	const erasure = await inTime(shared.erasure(key));
	if (erasure === null) return;
	if (!Number.isSafeInteger(erasure?.at) || !Number.isSafeInteger(erasure.until)) throw new Error('Document erasure store gave no valid answer');
	remember(key, { ...erasure, all: erasure.at });
}

/** The time a sync answer names. Never before an erasure this worker knows of. @param {string} name */
export const syncTime = (name) => Math.max(wallEpoch(), lastErasure(name).until);

/**
 * Whether a page may still hold content from before an erasure.
 * @param {string} name @param {unknown} synced the time of its last sync, null before the first one
 * @param {boolean} blank whether its copy is empty
 */
export function isBeforeErasure(name, synced, blank) {
	if (blank || synced === null) return false;
	const { until } = lastErasure(name);
	// Pages of an older build name no time.
	return until > 0 && (typeof synced !== 'number' || !(synced >= until));
}

/**
 * For how many milliseconds content from a peer may be from before an
 * erasure, because the peer has not dropped the document yet. After an
 * erasure of single workers the peer may never do so, or have started later
 * and not know, so that is assumed for a while only.
 * @param {DocErasure} here @param {number} there the last erasure the replica of the peer comes after
 */
export function distrustFor(here, there) {
	if (there >= here.at) return 0;
	return shared !== null && there < here.all ? Infinity : Math.max(0, here.at + MARGIN_MS - wallEpoch());
}

/** Keep documents closed on this worker until the returned function is called. @param {string[]} names */
export function closeDuringErasure(names) {
	const { promise, resolve } = Promise.withResolvers();
	for (const name of names) running.set(name, (running.get(name) ?? new Set()).add(promise));
	return () => {
		for (const name of names) {
			const open = running.get(name);
			open?.delete(promise);
			if (open?.size === 0) running.delete(name);
		}
		resolve(undefined);
	};
}

/** @param {string} name */
export const isErasing = (name) => running.has(name);

/** Wait for the erasure that is running on a document. False when it takes too long. @param {string} name */
export async function erasureDone(name) {
	await inTime(Promise.all(running.get(name) ?? []));
	return !running.has(name);
}

/** @internal Tests only. */
export function _resetDocErasures() {
	erasures.clear();
	running.clear();
	floor = 0;
	shared = null;
}
