// @ts-check
import { monotonicNow, setTimer } from '../shared/runtime.js';
import { _enterInFlight, _exitInFlight } from './lifecycle.js';
import { _closedWs } from './state.js';
import { _rpcClosedSockets } from './metrics.js';

// A connection whose send buffer is full refuses a frame, and the page would
// wait for the answer until its own timeout. The answer of a plain call waits
// here as text and leaves once the buffer has room, because the call ran and
// asking again would run it twice.
//
// Rows of a stream are not kept: events published meanwhile are lost for this
// connection too, so old rows would leave a gap. The stream is refused instead,
// in a few bytes, and the client asks again.

const RETRY_MS = 50;
const KEEP_MS = 30_000;
/** Characters of answers that wait for one connection and for the whole process. */
const CONNECTION_MAX = 4 * 1024 * 1024;
const PROCESS_MAX = 64 * 1024 * 1024;
/** Room above both limits for the notices that take the place of answers. */
const NOTICES_MAX = 1024 * 1024;
/** What an entry of the list costs next to its text. */
const ITEM_COST = 256;
/** Answers that leave together share a frame up to this many characters. */
const FRAME_MAX = 256 * 1024;

/** @typedef {{ answer: any, text: string, until: number, kept: boolean }} Item */
/** @typedef {{ platform: any, items: Item[], size: number, holds: boolean, sending: boolean }} Waiting */
/** @type {Map<any, Waiting>} */
const waiting = new Map();
let total = 0;
let scheduled = false;

function schedule() {
	if (scheduled) return;
	scheduled = true;
	setTimer(sendWaiting, RETRY_MS)?.unref?.();
}

function sendWaiting() {
	scheduled = false;
	for (const [ws, entry] of waiting) sendItems(ws, entry);
	if (waiting.size > 0) schedule();
}

/** @param {any} ws @param {Waiting} entry */
function forget(ws, entry) {
	waiting.delete(ws);
	total -= entry.size;
	entry.size = 0;
	entry.items = [];
	if (entry.holds) _exitInFlight();
	entry.holds = false;
}

/** @param {Waiting} entry @param {number} count */
function removeFirst(entry, count) {
	for (const { text } of entry.items.splice(0, count)) {
		entry.size -= text.length + ITEM_COST;
		total -= text.length + ITEM_COST;
	}
}

/**
 * Drop what has waited too long. A notice takes the place of an answer, before
 * those that came after it.
 * @param {Waiting} entry @param {number} now
 */
function expire(entry, now) {
	const { items } = entry;
	entry.items = [];
	for (const item of items) {
		if (now <= item.until) { entry.items.push(item); continue; }
		entry.size -= item.text.length + ITEM_COST;
		total -= item.text.length + ITEM_COST;
		if (item.kept) add(entry, item.answer, JSON.stringify(item.answer), false);
	}
}

/**
 * Send what waits for a connection, in the order it was put away.
 * Returns true when nothing waits any more.
 * @param {any} ws @param {Waiting} entry
 */
function sendItems(ws, entry) {
	// A hook of the application that runs inside send() can answer a call.
	if (entry.sending) return false;
	if (_closedWs.has(ws) || _rpcClosedSockets.has(ws)) {
		forget(ws, entry);
		return true;
	}
	entry.sending = true;
	try {
		const now = monotonicNow();
		if (entry.items.some(({ until }) => now > until)) expire(entry, now);
		// An empty frame asks for room, so a page that never reads costs a few
		// bytes a turn, however much waits. The adapter answers 2 for a refusal.
		if (entry.items.length > 0 && entry.platform.send(ws, '__rpc', '__batch', { batch: [] }) === 2) return false;
		while (entry.items.length > 0) {
			let count = 1;
			let size = entry.items[0].text.length;
			while (count < entry.items.length && size + entry.items[count].text.length <= FRAME_MAX) size += entry.items[count++].text.length;
			const batch = [];
			for (let i = 0; i < count; i++) batch.push(JSON.parse(entry.items[i].text));
			if (entry.platform.send(ws, '__rpc', '__batch', { batch }) === 2) return false;
			removeFirst(entry, count);
		}
	} catch {
		// The connection closed.
	} finally {
		entry.sending = false;
	}
	forget(ws, entry);
	return true;
}

/** @param {Waiting} entry @param {any} answer @param {string} text @param {boolean} kept */
function add(entry, answer, text, kept) {
	const cost = text.length + ITEM_COST;
	const extra = kept ? 0 : NOTICES_MAX;
	if (entry.size + cost > CONNECTION_MAX + extra || total + cost > PROCESS_MAX + 16 * extra) return false;
	entry.items.push({ answer, text, until: monotonicNow() + KEEP_MS, kept });
	entry.size += cost;
	total += cost;
	if (kept && !entry.holds) {
		// A shutdown waits for answers that are on their way.
		entry.holds = true;
		_enterInFlight();
	}
	return true;
}

/** @param {any} ws @param {any} platform @returns {Waiting} */
function entryOf(ws, platform) {
	let entry = waiting.get(ws);
	if (!entry) waiting.set(ws, entry = { platform, items: [], size: 0, holds: false, sending: false });
	schedule();
	return entry;
}

/**
 * Send an answer behind those that wait for the connection. Returns what
 * `platform.send` returned: 2 when the connection has no room.
 * @param {any} ws @param {any} platform @param {string} event @param {any} answer
 */
export function _sendAnswer(ws, platform, event, answer) {
	if (waiting.size > 0) {
		const entry = waiting.get(ws);
		if (entry !== undefined && !sendItems(ws, entry)) return 2;
	}
	return platform.send(ws, '__rpc', event, answer);
}

/**
 * Keep the refused answer of a call that ran. Where there is no room to keep
 * it, or it waits for too long, the page gets `notice` instead.
 * Returns whether the answer is kept.
 * @param {any} ws @param {any} platform @param {string} text The answer as JSON, with its id @param {any} notice
 */
export function _keepAnswer(ws, platform, text, notice) {
	const entry = entryOf(ws, platform);
	if (add(entry, notice, text, true)) return true;
	add(entry, notice, JSON.stringify(notice), false);
	return false;
}

/**
 * Tell a page that its stream was refused, once the connection takes frames again.
 * @param {any} ws @param {any} platform @param {any} answer A failure answer without rows
 */
export function _refuseLater(ws, platform, answer) {
	add(entryOf(ws, platform), answer, JSON.stringify(answer), false);
}
