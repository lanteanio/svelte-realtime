// @ts-check
import { readFileSync } from 'node:fs';
import { _moduleExports, _unreadExports } from './extract-options.js';

/** @typedef {import('./extract-options.js').PossibleValue} PossibleValue */

/** What a wrong or missing stub is called, and what to do about it. */
const _ADVICE = new Map([
	['upload', { needs: 'an upload stub', docs: 'uploads' }],
	['binary', { needs: 'a binary stub', docs: 'binary' }],
	...['stream', 'channel', 'derived', 'aggregate', 'flag', 'room', 'multiplayer', 'smooth', 'doc', 'map', 'array']
		.map(kind => /** @type {[string, { needs: string, docs: string }]} */ ([kind, { needs: 'a live.' + kind + '() stub', docs: 'streams' }]))
]);

/**
 * Warn about each export that is an upload, a binary function or a stream which
 * the file does not show, because its value is imported or can change.
 * Its client stub cannot be right. Everything else stays silent: plain RPC
 * handlers need no more than the stub they get, and an import that cannot be
 * read proves nothing.
 *
 * Returns undefined when the file settles every export. Otherwise resolves to
 * the names it warned about.
 * @param {string} source
 * @param {string} file - the live module as the user knows it, without extension
 * @param {(from: string, importer?: string) => Promise<string | null>} resolve
 * @returns {Promise<Set<string>> | undefined}
 */
export function _reportUnreadExports(source, file, resolve) {
	// A name with a leading underscore is reserved and gets no stub anywhere.
	const unread = _unreadExports(source, file).filter(({ name }) => !name.startsWith('_'));
	if (unread.length === 0) return undefined;

	/** @type {Map<string, (name: string) => PossibleValue[]>} */
	const modules = new Map();
	/**
	 * @param {PossibleValue} value
	 * @param {string | undefined} importer
	 * @param {Set<string>} seen - names already followed, so a cycle ends
	 * @returns {Promise<string | null>}
	 */
	const kindOf = async (value, importer, seen) => {
		if ('kind' in value) return _ADVICE.has(value.kind) ? value.kind : null;
		let path, exported;
		try {
			path = await resolve(value.from, importer);
			if (!path || !/\.[cm]?[jt]sx?$/.test(path) || seen.has(path + '\0' + value.name)) return null;
			seen.add(path + '\0' + value.name);
			exported = modules.get(path);
			if (!exported) modules.set(path, exported = _moduleExports(readFileSync(path, 'utf8')).values);
		} catch { return null; }
		for (const next of exported(value.name)) {
			const kind = await kindOf(next, path, seen);
			if (kind) return kind;
		}
		return null;
	};

	return (async () => {
		/** @type {Set<string>} */
		const reported = new Set();
		for (const { name, wrapped, values } of unread) {
			for (const value of values) {
				const kind = await kindOf(value, undefined, new Set());
				if (!kind) continue;
				const { needs, docs } = /** @type {{ needs: string, docs: string }} */ (_ADVICE.get(kind));
				const origin = 'from' in value ? `is imported from '${value.from}'`
					: kind === 'binary' && values.length === 1 ? 'is wrapped by another function' : 'is held in a name or an object that can change';
				const remedy = kind === 'binary' && wrapped
					? 'Declare live.binary() in this file, around the other wrappers.'
					: `Declare the live.${kind}(...) in this file${'from' in value ? '' : ', in a const'}.`;
				console.warn(
					`[svelte-realtime] ${file} exports '${name}', which needs ${needs} but does not get one: its live.${kind}() ${origin}. ${remedy}\n  See: https://svti.me/${docs}`
				);
				reported.add(name);
				break;
			}
		}
		return reported;
	})();
}
