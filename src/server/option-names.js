// @ts-check
import { optionProblem } from '../shared/declaration-options.js';
import { _IS_DEV } from './env.js';

const _warned = new Set();

/**
 * Refuse a declaration with a protective option it would ignore. Any other
 * unknown option is named once in development. An option set to undefined
 * counts as absent, so shared option objects can be spread.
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
