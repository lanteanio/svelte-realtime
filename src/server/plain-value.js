// @ts-check
// Some options call a function of the application and use what it returns at
// once: the key of a rate limit, the leader check, the transform of a stream,
// a reducer. A promise is no such value. As a key it reads "[object Promise]"
// for every caller, as a yes or no it is always yes, as data it is {}, and
// when it rejects nobody is there to handle it.

/**
 * Refuse an async function where such an option is declared.
 * @param {unknown} fn
 * @param {string} option - the option with its owner, as the message names it
 * @param {string} wayOut - what to do instead
 */
export function _assertPlainOption(fn, option, wayOut) {
	if (typeof fn !== 'function') return;
	const kind = Object.prototype.toString.call(fn);
	if (kind === '[object AsyncFunction]' || kind === '[object AsyncGeneratorFunction]') {
		const result = kind === '[object AsyncFunction]' ? 'a promise' : 'an async iterator';
		throw new TypeError('[svelte-realtime] ' + option + ' must be a synchronous function: its result is used at once, and an async function returns ' + result + '. ' + wayOut);
	}
}

/**
 * Whether the function of such an option returned a promise. The promise gets
 * a handler here, so a lookup that rejects cannot end the process.
 * @param {any} value
 * @returns {boolean}
 */
export function _isPromised(value) {
	if (value === null || typeof value !== 'object' || typeof value.then !== 'function') return false;
	try { value.then(undefined, () => {}); } catch { /* a thenable of the application */ }
	return true;
}

/**
 * Let go of what a callback returned. Nobody waits for it, and a rejection is
 * ignored like a throw. For callbacks that are only told about something.
 * @param {any} value
 */
export function _dropResult(value) {
	if (value) _isPromised(value);
}

/**
 * The value such a function returned. A promise counts as if it had thrown.
 * @template T
 * @param {T} value
 * @param {string} option
 * @returns {T}
 */
export function _plainValue(value, option) {
	// Runs for every publish and every reducer: one look at the result.
	if (value !== null && typeof value === 'object' && typeof /** @type {any} */ (value).then === 'function') {
		_isPromised(value);
		throw new TypeError('[svelte-realtime] ' + option + ' returned a promise. Its result is used at once, so it must be synchronous.');
	}
	return value;
}
