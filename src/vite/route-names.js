// @ts-check
import { realpathSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { _liveSource } from './extract-options.js';
import { _canonicalLiveFile, _isTestFile } from './paths.js';
import { BINARY_EXPORT_RE, DERIVED_EXPORT_RE, MULTIPLAYER_EXPORT_RE, ROOM_EXPORT_RE, RPC_EXPORT_PATTERNS, STREAM_EXPORT_RE, UPLOAD_EXPORT_RE } from './patterns.js';

/** What can have a wrapper inside, in the order in which their routes get registered. */
const _ROUTE_EXPORTS = [...RPC_EXPORT_PATTERNS, STREAM_EXPORT_RE, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE, DERIVED_EXPORT_RE, MULTIPLAYER_EXPORT_RE, ROOM_EXPORT_RE];

const _NAMES = "globalThis[Symbol.for('svelte-realtime.name-routes')]";

/**
 * Code around a live module that tells the server the paths of its exports as
 * soon as it has run. The code in front runs after the imports. The registry
 * loads the module on the first call to an export, but another module can
 * import it and call one before that. It goes through a global: an import would
 * fail where a test replaces `svelte-realtime/server` by a mock.
 * @param {string} code What this load of the module runs. The file can already hold a newer version with other exports.
 * @param {string} id
 * @param {string} liveDir
 * @param {string} dir
 * @returns {[string, string] | null}
 */
export function _routeNames(code, id, liveDir, dir) {
	const file = id.split('?')[0].split('/').join(sep);
	if (!/\.[jt]s$/.test(file) || /\.(?:shared|d)\.[jt]s$/.test(file) || _isTestFile(file)) return null;
	let base = liveDir, filePath = _canonicalLiveFile(base, file);
	if (!filePath) {
		// Vite names a module by its real path when src/live is a link.
		try { base = realpathSync(liveDir); } catch { return null; }
		filePath = base === liveDir ? null : _canonicalLiveFile(base, file);
		if (!filePath) return null;
	}
	const rel = relative(base, filePath).split(sep).join('/').replace(/\.[jt]s$/, '');
	const { scan, locals } = _liveSource(code, `${dir}/${rel}`);
	/** @type {Set<string>} */
	const names = new Set();
	for (const pattern of _ROUTE_EXPORTS) {
		pattern.lastIndex = 0;
		for (const match of scan.matchAll(pattern)) names.add(match[1]);
	}
	if (names.size === 0) return null;
	return [`const __liveBegun = ${_NAMES}?.begin(); `, `\n;${_NAMES}?.name(${JSON.stringify(rel)}, { ${Array.from(names, name => (locals?.has(name) ? `${name}: ${locals.get(name)}` : name)).join(', ')} }, __liveBegun);\n`];
}
