// @ts-check
import { MAX_BYTES, MAX_EVENTS, _roughSize } from './early-events.js';
import { LiveError } from './live-error.js';
import { _reportDeferredPublish } from './publish-guard.js';
import { _refreshProjectionCache } from './publish-helpers.js';
import { _copyEventData } from './reactive.js';

// What the server publishes while init of the app runs. The live files with
// transform and piiRedact load after it, so until then nobody knows what a
// row may show.

/** null while publishes are sent at once. @type {{ topic: unknown, send: () => unknown }[] | null} */
export let heldPublishes = null;
let _bytes = 0;

/** From here on publishes wait. */
export function _startHolding() {
	if (heldPublishes !== null) return;
	heldPublishes = [];
	_refreshProjectionCache();
}

/**
 * Keep a publish for later. The caller may change its rows after this returns.
 * @param {unknown} topic
 * @param {any} data
 * @param {(copy: any) => unknown} send
 * @returns {true}
 */
export function _holdPublish(topic, data, send) {
	const held = /** @type {NonNullable<typeof heldPublishes>} */ (heldPublishes);
	const bytes = held.length < MAX_EVENTS ? _roughSize(data) : Infinity;
	if (_bytes + bytes > MAX_BYTES) {
		throw new LiveError('UNAVAILABLE', 'Too much was published before init of the server ended. It keeps 10,000 publishes or 64 MB until the live modules with stream policies are loaded.');
	}
	_bytes += bytes;
	const copy = _copyEventData(data);
	held.push({ topic, send: () => send(copy) });
	return true;
}

/** Every policy is known: send what waited, in order, and hold nothing any more. */
export function _sendHeld() {
	const held = _takeHeld();
	for (const { topic, send } of held) {
		// The call that published has returned.
		try { send(); } catch (error) { _reportDeferredPublish('startup', topic, error); }
	}
}

/** A policy is missing for good. Sending could show what it hides. @param {unknown} error */
export function _dropHeld(error) {
	const held = _takeHeld();
	if (held.length > 0) _reportDeferredPublish('startup', held[0].topic, error, held.length);
}

function _takeHeld() {
	const held = heldPublishes ?? [];
	heldPublishes = null;
	_bytes = 0;
	_refreshProjectionCache();
	return held;
}
