import { performance } from 'node:perf_hooks';
import { monotonicNow, setTimer, clearTimer, setImmediateTimer } from '../shared/runtime.js';
import { mergeUpdates } from './doc-admission.js';
import { _isShuttingDown } from './lifecycle.js';

// Turns for document work.
//
// A piece of document work cannot be interrupted, and all frames that one
// connection has sent are handled one after the other before anybody else is
// served. Most edits take a small part of a millisecond. A sync of a large
// document takes a few, and so does an edit when very many people have written
// to the document.
//
// So the work is timed. Once it has filled a turn of the event loop, whatever
// comes next waits for the following one. A connection that keeps the server
// busy for longer also shares a part of the time with others like it. What
// waits of a connection stays in the order it came in, and edits that wait
// together are applied as one update. While nothing takes long, all this costs
// two looks at the clock for each edit.

/** Document work in one turn of the event loop. */
const TURN_MS = 20;
/** From this much on it is watched whether the event loop has turned. */
const WATCH_MS = 5;
/** What the long work of a connection may take before it has to share, and the part of the time it gets back. */
const FREE_MS = 200;
const BACK = 0.01;
/** How far beyond that it can get. It shares for some seconds after its last long work. */
const MAX_DEBT_MS = 50;
/** What an edit usually takes at most. Only what is above it counts for the connection. */
const USUAL_MS = 0.25;
/** The pause after a piece of work of those who share, as a multiple of the piece. */
const REST = 3;
const MAX_REST_MS = 1000;
/** So long after the start of a pause it is looked whether anybody else needs the time, and how busy the event loop may be then. */
const LOOK_MS = 2;
const IDLE = 0.2;
/** The pause while a sync that has its turn still waits for its guard or the store. */
const GUARD_REST_MS = 100;
/** How long the other work of a connection waits for such a sync. */
const GUARD_WAIT_MS = 10000;
/** What a stored document takes to build, roughly. */
const BUILD_BYTES_PER_MS = 10000;
/** Edits that are applied together: so many, and no more bytes unless a single one is larger. */
const MERGE_EDITS = 512;
const MERGE_BYTES = 65536;
/** What may wait of one connection, and of all together. */
const MAX_BYTES = 2097152;
const MAX_TOTAL_BYTES = 67108864;
/** So many syncs of one connection wait. Each holds a permit that a call of somebody else could use. */
const MAX_TURNS = 16;
/** Memory a waiting edit holds besides its bytes. */
const EDIT_OVERHEAD_BYTES = 256;

/**
 * @typedef {{ mount: object, mountId: unknown, bytes: Uint8Array | number[], limit: number, size?: number,
 *   apply: (bytes: Uint8Array | number[], alone: boolean) => boolean, settle: (error: unknown) => void }} WaitingEdit
 *   `mount` and `mountId` tell which edits belong together and `limit` how large an update may be. `apply` answers false
 *   for a refusal unless the edit is alone. It throws the refusal of an edit that is, and counts its work. `size` is what
 *   the line counted for the edit, which stays the same when its bytes are replaced.
 * @typedef {{ start: (end: () => void) => void }} WaitingTurn
 * @typedef {{ work: Array<WaitingEdit | WaitingTurn>, bytes: number, turns: number, failing: number, turn: any }} Waiting `failing`: so many of
 *   the first edits were refused together. `turn` is the timer of work that has its turn and has not ended it.
 */

/** What is left for a connection whose work took long. @type {WeakMap<object, { left: number, at: number }>} */
const budgets = new WeakMap();
/** What waits, by connection in the order of their turns. @type {Map<object, Waiting>} */
let line = new Map();
let waitingBytes = 0;
/** Work since the event loop turned, as far as that is known. */
let worked = 0;
let watching = false;
let lastEnd = 0;
/** When those who share may go on, 0 when nobody waits for that. */
let restUntil = 0;
/** Nobody else needed the time, so the whole turn is for those who share. */
let free = false;
/** @type {any} */
let timer = null;

/**
 * Whether a connection has used up what it may take before it shares.
 * @param {object} owner @param {number} now
 */
function shares(owner, now) {
	const budget = budgets.get(owner);
	if (budget === undefined) return false;
	budget.left = Math.min(FREE_MS, budget.left + (now - budget.at) * BACK);
	budget.at = now;
	if (budget.left === FREE_MS) budgets.delete(owner);
	return budget.left <= 0;
}

/** Whether the document work of a connection has to wait for its turn. @param {object} owner */
export function docMustWait(owner) {
	if (worked >= TURN_MS) return true;
	if (line.size === 0) {
		if (restUntil === 0) return false;
		if (monotonicNow() >= restUntil) {
			restUntil = 0;
			return false;
		}
	} else if (line.has(owner)) return true;
	return shares(owner, monotonicNow());
}

/**
 * Count document work that a connection caused and that ends now.
 * @param {object} owner @param {number} started
 */
export function noteDocWork(owner, started) {
	const now = monotonicNow();
	// Work of several connections can overlap where one had to wait for a promise.
	const took = now - (started > lastEnd ? started : lastEnd);
	lastEnd = now;
	worked += took;
	if (worked >= WATCH_MS) watch();
	const long = took - USUAL_MS;
	if (long <= 0) return;
	shares(owner, now);
	const budget = budgets.get(owner) ?? { left: FREE_MS, at: now };
	budgets.set(owner, budget);
	budget.left = Math.max(-MAX_DEBT_MS, budget.left - long);
	if (budget.left <= 0) restUntil = free ? 0 : now + Math.min(MAX_REST_MS, took * REST);
}

/**
 * A stored document is about to be built. What else asks before that is done waits for the next turn, unless it is small.
 * @param {number} bytes
 */
export function expectDocWork(bytes) {
	worked += bytes / BUILD_BYTES_PER_MS;
	if (worked >= WATCH_MS) watch();
}

function watch() {
	if (watching) return;
	watching = true;
	setImmediateTimer(() => {
		watching = false;
		if (free) {
			free = false;
			restUntil = Math.max(restUntil, monotonicNow() + Math.min(MAX_REST_MS, worked * REST));
		}
		worked = 0;
		pump();
	});
}

/** @param {object} owner @param {WaitingEdit | WaitingTurn} work */
function wait(owner, work) {
	let own = line.get(owner);
	if (own === undefined) line.set(owner, own = { work: [], bytes: 0, turns: 0, failing: 0, turn: null });
	own.work.push(work);
	watch();
	return own;
}

/**
 * An array of numbers takes eight times the memory of its bytes. One that holds
 * anything else is malformed, and so is the single byte that waits in its place.
 * @param {Uint8Array | number[]} bytes
 */
function pack(bytes) {
	if (bytes instanceof Uint8Array) return bytes;
	const packed = Uint8Array.from(bytes);
	return packed.every((byte, i) => byte === bytes[i]) ? packed : Uint8Array.of(255);
}

/**
 * Put an edit into the line. False when too much waits already.
 * @param {object} owner @param {WaitingEdit} edit
 */
export function queueDocWork(owner, edit) {
	const size = edit.bytes.length + EDIT_OVERHEAD_BYTES;
	const queued = line.get(owner)?.bytes ?? 0;
	if (queued > 0 && queued + size > MAX_BYTES) return false;
	// A first small edit is always taken, so that others cannot fill the line and lock everybody out.
	if ((queued > 0 || size > MERGE_BYTES) && waitingBytes + size > MAX_TOTAL_BYTES) return false;
	edit.bytes = pack(edit.bytes);
	edit.size = size;
	wait(owner, edit).bytes += size;
	waitingBytes += size;
	return true;
}

/**
 * Wait for a turn, behind everything that waits of the connection. Its later
 * work waits until the returned function is called.
 * @param {object} owner @returns {Promise<() => void>}
 */
export function docTurn(owner) {
	return new Promise((start) => { wait(owner, { start }).turns++; });
}

/** Whether as many syncs of a connection wait as may. @param {object} owner */
export function docTurnsFull(owner) {
	return (line.get(owner)?.turns ?? 0) >= MAX_TURNS;
}

/** Whether something waits of a connection, or an edit of any. @param {object} [owner] */
export function docWorkWaits(owner) {
	return owner === undefined ? waitingBytes > 0 : line.has(owner);
}

/**
 * Give the connections their turns, one after the other, until this turn of the
 * event loop is full. Edits of those who have taken less than half of what they
 * may go first, or they would wait behind the long work of everybody else.
 */
function pump() {
	if (timer !== null) { clearTimer(timer); timer = null; }
	for (const [owner, own] of line) {
		if (worked >= TURN_MS / 2) break;
		if (own.turn !== null || 'start' in own.work[0] || (budgets.get(owner)?.left ?? FREE_MS) < FREE_MS / 2) continue;
		line.delete(owner);
		step(owner, own, false);
		if (own.work.length > 0) line.set(owner, own);
	}
	let more = false, rests = false;
	for (const [owner, own] of line) {
		if (worked >= TURN_MS) { more = true; break; }
		if (own.turn !== null) continue;
		const now = monotonicNow();
		const sharing = shares(owner, now);
		if (sharing && now < restUntil && !_isShuttingDown()) { rests = true; continue; }
		line.delete(owner);
		const started = step(owner, own, sharing);
		if (own.turn !== null || own.work.length > 0) line.set(owner, own);
		// What it does comes after this function.
		if (started) { more = true; break; }
	}
	if (more) watch();
	// Not from the timer itself. It can fire right after the work of the last turn, before anybody else was served.
	else if (rests && !watching) rest();
}

/** Wait until those who share may go on. That is soon if the event loop has nothing else to do. */
function rest() {
	const left = Math.max(1, restUntil - monotonicNow());
	const before = left > LOOK_MS ? performance.eventLoopUtilization?.() : undefined;
	if (before === undefined) {
		timer = setTimer(watch, left);
	} else if (before.idle === 0 && before.active === 0 && process.threadCpuUsage) {
		// Bun reports zero for both counters. Let the previous turn finish
		// before sampling the thread, then wait at least one CPU accounting
		// tick (up to 16 ms on Windows). A shorter pause can just expire.
		const look = process.platform === 'win32' ? 18 : 6;
		timer = setTimer(() => {
			const remaining = restUntil - monotonicNow();
			if (remaining <= 0 || _isShuttingDown()) return watch();
			if (remaining <= look) {
				timer = setTimer(watch, remaining);
				return;
			}
			const cpu = process.threadCpuUsage();
			timer = setTimer(() => {
				const { user, system } = process.threadCpuUsage(cpu);
				resume(user + system > look * 1000 * IDLE);
			}, look);
		}, 1);
	} else {
		timer = setTimer(() => {
			const { idle, utilization } = performance.eventLoopUtilization(before);
			resume(idle === 0 || utilization > IDLE);
		}, LOOK_MS);
	}
}

/** @param {boolean} busy */
function resume(busy) {
	if (busy) {
		timer = setTimer(watch, Math.max(1, restUntil - monotonicNow()));
		return;
	}
	free = true;
	restUntil = 0;
	pump();
}

/** @param {object} owner @param {Waiting} own @param {boolean} sharing @returns {boolean} whether a turn was given away */
function step(owner, own, sharing) {
	const { work } = own;
	const first = work[0];
	if ('start' in first) {
		work.shift();
		own.turns--;
		const end = () => {
			if (own.turn !== held) return;
			clearTimer(held);
			own.turn = null;
			// It did no work, for example because the page has closed the document.
			if (restUntil === reserved) restUntil = 0;
			if (own.work.length === 0) line.delete(owner);
			else watch();
		};
		const held = own.turn = setTimer(end, GUARD_WAIT_MS);
		held?.unref?.();
		const reserved = sharing ? restUntil = monotonicNow() + GUARD_REST_MS : -1;
		first.start(end);
		return true;
	}
	const most = own.failing > 1 ? own.failing >> 1 : own.failing || MERGE_EDITS;
	const limit = Math.min(MERGE_BYTES, first.limit);
	let count = 1;
	for (let size = first.bytes.length; count < most && count < work.length; count++) {
		const next = work[count];
		if ('start' in next || next.mount !== first.mount || next.mountId !== first.mountId || (size += next.bytes.length) > limit) break;
	}
	const edits = /** @type {WaitingEdit[]} */ (work.slice(0, count));
	let done = true, error = null;
	try {
		if (count === 1) first.apply(first.bytes, true);
		else {
			let merged;
			const started = monotonicNow();
			try { merged = mergeUpdates(edits.map(({ bytes }) => /** @type {Uint8Array} */ (bytes))); }
			catch { /* One of them cannot be read. */ }
			noteDocWork(owner, started);
			done = merged !== undefined && merged.length <= first.limit && first.apply(merged, false);
		}
	} catch (refusal) { error = refusal; }
	if (!done) {
		// Halves find the one that is refused.
		own.failing = count;
		return false;
	}
	own.failing = Math.max(0, own.failing - count);
	work.splice(0, count);
	for (const { size = 0, settle } of edits) {
		own.bytes -= size;
		waitingBytes -= size;
		settle(error);
	}
	return false;
}

/** Test seam: the bytes counted for all that waits. */
export const _waitingDocBytes = () => waitingBytes;

/** Test seam. */
export function _resetDocTurns() {
	for (const { turn } of line.values()) if (turn !== null) clearTimer(turn);
	line = new Map();
	if (timer !== null) clearTimer(timer);
	timer = null;
	waitingBytes = worked = lastEnd = restUntil = 0;
	free = false;
}
