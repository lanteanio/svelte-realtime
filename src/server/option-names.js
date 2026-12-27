// @ts-check
import { optionProblem } from '../shared/declaration-options.js';
import { _IS_DEV } from './env.js';

const _warned = new Set();

/**
 * The value of an option that limits something, or undefined for the default.
 * Every comparison with NaN or with a text such as '10MB' is false, so such a
 * limit would never apply. A plain number as text, as the environment has it,
 * is converted.
 * @param {string} option - the declaration and the option, as the message names them
 * @param {any} value
 * @param {string} form - what to write
 * @param {boolean} [whole] - whether a fraction makes no sense
 * @returns {number | undefined}
 */
export function _limitOption(option, value, form, whole = false) {
	if (value === undefined || value === null) return undefined;
	const limit = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	if (typeof limit === 'number' && limit > 0 && (!whole || limit === Infinity || Number.isSafeInteger(limit))) return limit;
	const got = typeof value === 'string' ? JSON.stringify(value) : typeof value === 'number' ? String(value) : Array.isArray(value) ? 'an array' : 'a value of type ' + typeof value;
	throw new TypeError('[svelte-realtime] ' + option + ' must be ' + form + ' or Infinity, got ' + got);
}

/**
 * Refuse a declaration with a protective option it would ignore, or a guard
 * with any unknown option. Other unknown options are named once in development.
 * An option set to undefined counts as absent, so shared option objects can be spread.
 * @param {string} kind A declaration name such as `live.stream`.
 * @param {any} options
 */
export function _checkOptionNames(kind, options) {
	if (options === null || typeof options !== 'object') return;
	for (const name of Object.keys(options)) {
		const problem = optionProblem(kind, name);
		if (!problem || options[name] === undefined) continue;
		if (problem.fatal) throw new TypeError('[svelte-realtime] ' + problem.message);
		if (!_IS_DEV || _warned.has(problem.message)) continue;
		_warned.add(problem.message);
		console.warn('[svelte-realtime] ' + problem.message);
	}
}
