// @ts-check
import { _findInCode } from './scanner.js';

// A page may read the topics of its streams only. The server refuses one that
// the page subscribes to by itself before any hook sees it, so nothing on the
// server can report the refusal. The import in the page can be seen.

const IMPORT_RE = /\bimport\s*\{([^}]*)\}\s*from\s*['"]svelte-adapter-uws\/client['"]|\bimport\b[^;'"]*?\bfrom\s*['"]svelte-adapter-uws\/plugins\/(\w+)\/client['"]/g;
const SUBSCRIBING = new Set(['on', 'crud', 'lookup', 'latest', 'count', 'once']);
let _isReported = false;

/** Reset for tests. @internal */
export function _resetOwnTopicNotice() { _isReported = false; }

/**
 * What a module of the app imports to subscribe to a topic by itself, or null.
 * @param {string} code
 */
export function _ownTopicImport(code) {
	if (!code.includes('svelte-adapter-uws/')) return null;
	for (const { text, code: isCode } of _findInCode(IMPORT_RE, code)) {
		if (!isCode) continue;
		const [, names, plugin] = /** @type {RegExpExecArray} */ (new RegExp(IMPORT_RE.source).exec(text));
		if (plugin) return `the ${plugin} plugin of the adapter`;
		const name = names.split(',').map((entry) => entry.trim().split(/\s+as\s+/)[0]).find((entry) => SUBSCRIBING.has(entry));
		if (name) return `${name}()`;
	}
	return null;
}

/**
 * Say once per process which switch such a page needs.
 * @param {string} code
 * @param {string} file
 * @param {() => Promise<boolean>} isRefused
 */
export async function _noticeOwnTopics(code, file, isRefused) {
	if (_isReported) return;
	const way = _ownTopicImport(code);
	if (way === null) return;
	_isReported = true;
	if (!await isRefused()) { _isReported = false; return; }
	console.warn(
		`[svelte-realtime] ${file} uses ${way}. The server refuses a topic that no stream of the page granted with FORBIDDEN, also when your subscribe hook allows it. ` +
		'To allow some, set realtime({ authorizeWireSubscribe: false }) and export a subscribe hook that lets in the topics you mean and refuses all others.\n  See: https://svti.me/tenant'
	);
}
