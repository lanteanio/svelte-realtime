// @ts-check
// Reads what an application's subscribe gate answers, by the adapter's rule:
// a gate whose answer cannot be read stays closed.
import { monotonicNow } from '../shared/runtime.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';

const VERDICTS = 'Return false or a reason string to refuse, and true, null or undefined to allow.';

/** When each hook was last reported. @type {WeakMap<Function, number>} */
const _reportedAt = new WeakMap();

/**
 * Name the type of the answer, never the answer or the topic, once a minute per hook.
 * @param {'subscribe' | 'subscribeBatch'} name @param {Function} hook @param {string} lead @param {unknown} answer @param {string} fix
 */
function _reportUnreadable(name, hook, lead, answer, fix) {
	try {
		const at = monotonicNow();
		if (at - (_reportedAt.get(hook) ?? -Infinity) < 60_000) return;
		_reportedAt.set(hook, at);
		const type = Array.isArray(answer) ? 'array' : typeof answer;
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.subscribe', event: 'subscribe.answer.unreadable', severity: 'error', dataClass: 'operational',
			message: `The ${name} hook gave an answer Realtime cannot read, so the subscribe was refused. A topic that the page asks for itself gets INTERNAL_ERROR, a stream, document or smooth view UNAVAILABLE. ${lead} of type ${type}. ${fix}`,
			attributes: { hook: name, type }
		});
	} catch { /* Reporting cannot let the subscribe in. */ }
}

/**
 * The answer itself when it decides something, otherwise 'INTERNAL_ERROR'.
 * @param {unknown} answer
 * @param {'subscribe' | 'subscribeBatch'} name
 * @param {Function} hook
 * @returns {boolean | string | undefined}
 */
export function _readSubscribeAnswer(answer, name, hook) {
	if (answer === undefined || answer === null) return undefined;
	if (typeof answer === 'boolean' || typeof answer === 'string') return answer;
	_reportUnreadable(name, hook, name === 'subscribe' ? 'It returned a value' : 'One topic got a value', answer, VERDICTS);
	return 'INTERNAL_ERROR';
}

/**
 * Whether a batch answer can be read: nothing at all, or a plain object of any realm.
 * @param {unknown} answer
 * @param {Function} hook
 */
export function _isReadableBatchAnswer(answer, hook) {
	if (answer === undefined || answer === null) return true;
	if (typeof answer === 'object') {
		const prototype = Object.getPrototypeOf(answer);
		if (prototype === null || Object.getPrototypeOf(prototype) === null) return true;
	}
	_reportUnreadable('subscribeBatch', hook, 'It returned a value', answer, 'Return a plain object with a verdict for each topic to refuse, or nothing to allow them all.');
	return false;
}
