// @ts-check
import { monotonicNow, setTimer } from '../shared/runtime.js';
import { _closedWs } from './state.js';
import { _rpcClosedSockets } from './metrics.js';

// A connection whose send buffer is full refuses a frame, and the page would
// wait for the answer until its own timeout. Rows are not kept for it: events
// published meanwhile are lost for this connection too, so old rows would leave
// a gap. The stream is refused instead, in a few bytes that go out as soon as
// the buffer has room, and the client asks again.

const RETRY_MS = 50;
const KEEP_MS = 30_000;
const MAX_WAITING = 1000;

/** @typedef {{ platform: any, answers: any[], until: number }} Waiting */
/** @type {Map<any, Waiting>} */
const waiting = new Map();
let scheduled = false;

function schedule() {
	if (scheduled) return;
	scheduled = true;
	setTimer(sendWaiting, RETRY_MS)?.unref?.();
}

function sendWaiting() {
	scheduled = false;
	const now = monotonicNow();
	for (const [ws, entry] of waiting) {
		if (_closedWs.has(ws) || _rpcClosedSockets.has(ws) || now > entry.until) {
			waiting.delete(ws);
			continue;
		}
		try {
			// One answer asks for room, so a page that never reads costs one small
			// frame a turn, however many wait. The adapter answers 2 for a refusal.
			if (entry.platform.send(ws, '__rpc', '__batch', { batch: [entry.answers[0]] }) === 2) continue;
			entry.answers.shift();
			if (entry.answers.length === 0 || entry.platform.send(ws, '__rpc', '__batch', { batch: entry.answers }) !== 2) waiting.delete(ws);
		} catch {
			waiting.delete(ws);
		}
	}
	if (waiting.size > 0) schedule();
}

/**
 * Tell a page that its stream was refused, once the connection takes frames again.
 * @param {any} ws @param {any} platform @param {any} answer A failure answer without rows
 */
export function _refuseLater(ws, platform, answer) {
	const entry = waiting.get(ws);
	const until = monotonicNow() + KEEP_MS;
	if (!entry) waiting.set(ws, { platform, answers: [answer], until });
	else if (entry.answers.length < MAX_WAITING) {
		entry.answers.push(answer);
		entry.until = until;
	}
	schedule();
}
