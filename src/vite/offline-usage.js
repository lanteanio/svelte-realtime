// @ts-check
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { createRequire } from 'module';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { parse } from '@babel/parser';

const CLIENT_PACKAGE = 'svelte-realtime/client';

/**
 * A Vite HTML entry can import code outside the scanned source directory.
 * Keep the queue when it points elsewhere or has an inline module.
 * @param {string} index
 * @param {string} root
 * @param {boolean} required
 */
function _uncertainHtmlEntry(index, root, required) {
	let html;
	try { html = readFileSync(index, 'utf8'); }
	catch (error) { return required || error?.code !== 'ENOENT'; }
	const scanned = resolve(root, 'src');
	for (const [, attributes] of html.matchAll(/<script(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
		const fields = new Map();
		for (const [, name, double, single, bare] of attributes.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
			const key = name.toLowerCase();
			if (!fields.has(key)) fields.set(key, double ?? single ?? bare ?? '');
		}
		if (fields.get('type')?.trim().toLowerCase() !== 'module') continue;
		const src = fields.get('src');
		if (!src || src.startsWith('//') || /[\\%?#:]|\0/.test(src)) return true;
		const file = src.startsWith('/') ? resolve(root, src.slice(1)) : resolve(dirname(index), src);
		const inside = relative(scanned, file);
		if (isAbsolute(inside) || !_scannedSourcePath(inside) || !existsSync(file)) return true;
	}
	return false;
}

/** @param {any} node @returns {string | null} */
function _staticName(node) {
	return node?.type === 'Identifier' ? node.name : node?.type === 'StringLiteral' ? node.value : null;
}

/** @param {any} node */
function _clientSpecifier(node) {
	return node?.value === CLIENT_PACKAGE ||
		(node?.type === 'TemplateLiteral' && !node.expressions.length && node.quasis[0].value.cooked === CLIENT_PACKAGE);
}

/**
 * A literal options object with only named own properties cannot acquire a
 * queue configuration from an unknown spread or computed key.
 * @param {any} node
 */
function _knownOptions(node) {
	return node?.type === 'ObjectExpression' && node.properties.every((/** @type {any} */ prop) => {
		const name = prop.computed ? (prop.key?.type === 'StringLiteral' ? prop.key.value : null) : _staticName(prop.key);
		return name !== null && name !== 'offline' && name !== '__proto__';
	});
}

/**
 * Keep the queue when an imported configure binding escapes a direct
 * options-object call or when the options depend on runtime values.
 * @param {string} code
 * @param {string} file
 * @param {string} [markup] Svelte markup, where a script binding may be read
 * @param {string} [fullSource] Full component source for conservative occurrence accounting
 */
function _uncertainConfigure(code, file, markup, fullSource) {
	// Markup expressions (or any unextracted script block) can load the client directly.
	if (markup?.includes(CLIENT_PACKAGE) && (
		/\b(?:import|require)\s*(?:\(|\/[/*])/.test(markup) ||
		(/(['"`])svelte-realtime\/client\1/.test(markup) && /\b(?:import|export|require)\b/.test(markup))
	)) return true;
	if (!code.includes(CLIENT_PACKAGE)) return false;
	/** @type {any} */
	let program;
	try {
		const typescript = /\.[cm]?tsx?$/.test(file) || /\.(?:svelte|svx)$/.test(file);
		const jsx = /\.(?:jsx|tsx)$/.test(file);
		program = parse(code, {
			sourceType: 'unambiguous',
			createImportExpressions: true,
			plugins: [...(typescript ? /** @type {const} */ (['typescript']) : []), ...(jsx ? /** @type {const} */ (['jsx']) : [])]
		}).program;
	} catch { return true; }
	const imports = new Set();
	const namespaces = new Set();
	/** @type {Map<string, number>} */
	const safeCounts = new Map();
	const addSafe = (/** @type {string} */ name, /** @type {number} */ count = 1) => safeCounts.set(name, (safeCounts.get(name) ?? 0) + count);
	let parsedClientDecls = 0;
	for (const node of program.body) {
		if (node.source?.value !== CLIENT_PACKAGE) continue;
		parsedClientDecls++;
		if (node.type !== 'ImportDeclaration') {
			if (node.type === 'ExportAllDeclaration' || node.specifiers?.some((/** @type {any} */ specifier) =>
				specifier.type === 'ExportNamespaceSpecifier' || _staticName(specifier.local) === 'configure')) return true;
			continue;
		}
		if (node.importKind === 'type') continue;
		for (const specifier of node.specifiers) {
			if (specifier.type === 'ImportNamespaceSpecifier') {
				namespaces.add(specifier.local.name);
				addSafe(specifier.local.name, 1);
			} else if (specifier.type !== 'ImportSpecifier') return true;
			else if (specifier.importKind !== 'type' && _staticName(specifier.imported) === 'configure') {
				imports.add(specifier.local.name);
				const sameName = specifier.imported.start !== specifier.local.start &&
					code.slice(specifier.imported.start, specifier.imported.end) === specifier.local.name;
				addSafe(specifier.local.name, sameName ? 2 : 1);
			}
		}
	}
	if (markup && [...imports, ...namespaces].some((name) => markup.includes(name))) return true;
	/** @type {{ node: any, parent: any, grandparent: any }[]} */
	const pending = [{ node: program, parent: null, grandparent: null }];
	for (const next of pending) {
		const { node, parent, grandparent } = next;
		if ((node.type === 'ImportExpression' && _clientSpecifier(node.source)) ||
			(node.type === 'TSExternalModuleReference' && node.expression?.value === CLIENT_PACKAGE) ||
			(node.type === 'CallExpression' && node.callee?.name === 'require' && _clientSpecifier(node.arguments[0]))) return true;
		if (node.type === 'Identifier' && parent?.type !== 'ImportSpecifier' && parent?.type !== 'ImportNamespaceSpecifier') {
			if (imports.has(node.name)) {
				if (!(parent?.type === 'CallExpression' && parent.callee === node && parent.arguments.length === 1 && _knownOptions(parent.arguments[0]))) return true;
				addSafe(node.name, 1);
			}
			if (namespaces.has(node.name)) {
				if (parent?.type !== 'MemberExpression' || parent.object !== node) return true;
				const name = parent.computed ? (parent.property.type === 'StringLiteral' ? parent.property.value : null) : _staticName(parent.property);
				if (name === null || (name === 'configure' && !(grandparent?.type === 'CallExpression' && grandparent.callee === parent && grandparent.arguments.length === 1 && _knownOptions(grandparent.arguments[0])))) return true;
				addSafe(node.name, 1);
			}
		}
		for (const value of Object.values(node)) {
			for (const child of Array.isArray(value) ? value : [value]) {
				if (child && typeof child === 'object' && typeof child.type === 'string') pending.push({ node: child, parent: node, grandparent: parent });
			}
		}
	}
	if (fullSource !== undefined) {
		// Fail safe if any client specifier or imported configure binding exists
		// outside verified AST nodes (e.g. Unicode escapes, comments, or unextracted blocks).
		if ((imports.size || namespaces.size) && /\\u/i.test(fullSource)) return true;
		const rawClientCount = fullSource.match(/(['"`])svelte-realtime\/client\1/g)?.length ?? 0;
		if (rawClientCount > parsedClientDecls) return true;
		for (const name of [...imports, ...namespaces]) {
			const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const rawCount = fullSource.match(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g'))?.length ?? 0;
			if (rawCount > (safeCounts.get(name) ?? 0)) return true;
		}
	}
	return false;
}

/**
 * Source that can configure or read the client offline queue: an `offline`
 * key, a shorthand `{ offline }` property (also before a comment), `.offline`
 * member access, a quoted or bracketed `'offline'` key, or an exported
 * `offline` binding that a spread or namespace import can hand to
 * `configure()`. A word in prose, an `'offline'` event name, a plain
 * parameter or a CSS class does not count. A match only keeps the queue in
 * the build, so the pattern errs on the side of matching.
 */
const OFFLINE_USAGE = new RegExp([
	/(?<![\w$])offline\s*:/.source,
	/[{,]\s*offline\s*(?=[,}]|\/[/*])/.source,
	/\.offline(?![\w$-])/.source,
	/['"`]offline['"`]\s*:/.source,
	/\[\s*['"`]offline['"`]\s*\]/.source,
	/\bexport\s+(?:const|let|var|async\s+function|function\*?)\s*offline(?![\w$])/.source,
	/\bexport\s*\{[^}]*(?<![\w$])offline(?![\w$])[^}]*\}/.source
].join('|'));

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.svelte', '.svx', '.json']);

/**
 * Validate structural CSS invariants on a candidate `<style>` body: balanced
 * braces/parens/strings/comments, and every `{` must follow a non-empty CSS
 * selector or at-rule prelude (never start-of-body, `{`, `}`, `;`, `(`, `,`,
 * `:`, `?`, or `=`).
 * @param {string} body
 * @returns {boolean}
 */
function _hasValidCssStructure(body) {
	let braceDepth = 0;
	let parenDepth = 0;
	let lastSig = '';
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (/\s/.test(ch)) continue;
		if (ch === '/' && body[i + 1] === '*') {
			const end = body.indexOf('*/', i + 2);
			if (end < 0) return false;
			i = end + 1;
			continue;
		}
		if (ch === '"' || ch === '\'') {
			let closed = false;
			for (let j = i + 1; j < body.length; j++) {
				if (body[j] === '\\') { j++; continue; }
				if (body[j] === ch) { i = j; closed = true; break; }
				if (body[j] === '\n') return false;
			}
			if (!closed) return false;
			lastSig = ch;
			continue;
		}
		if (ch === '{') {
			if (!lastSig || '{};(,:=?&|'.includes(lastSig)) return false;
			braceDepth++;
			lastSig = ch;
			continue;
		}
		if (ch === '}') {
			if (--braceDepth < 0) return false;
			lastSig = ch;
			continue;
		}
		if (ch === '(') {
			parenDepth++;
			lastSig = ch;
			continue;
		}
		if (ch === ')') {
			if (--parenDepth < 0) return false;
			lastSig = ch;
			continue;
		}
		lastSig = ch;
	}
	return braceDepth === 0 && parenDepth === 0;
}

/**
 * Check whether a top-level `<style>` body looks like plain CSS and cannot
 * conceal HTML tags, comments, client imports, `configure`, arrow functions,
 * backticks, JS offline keys, or `.offline` inside JS expressions.
 * @param {string} body
 * @returns {boolean}
 */
function _isSafeStyleBody(body) {
	if (UNSAFE_STYLE_BODY.test(body) || body.includes(CLIENT_PACKAGE) || body.includes('`')) return false;
	if (!_hasValidCssStructure(body)) return false;
	const dotOffline = /\.offline(?![\w$-])/g;
	let match;
	while ((match = dotOffline.exec(body)) !== null) {
		// Inspect the selector prefix back to the nearest rule boundary `{`, `}`, `;`, or start.
		let start = match.index;
		let bracketDepth = 0;
		let parenBalance = 0;
		let cssPseudoParens = 0;
		while (start > 0) {
			const ch = body[start - 1];
			if (ch === ']') { bracketDepth++; start--; continue; }
			if (ch === '[') { if (bracketDepth > 0) bracketDepth--; start--; continue; }
			if (bracketDepth === 0) {
				if (ch === '{' || ch === '}' || ch === ';') break;
				if (ch === ')') parenBalance++;
				else if (ch === '(') {
					if (parenBalance > 0) parenBalance--;
					else {
						if (!/(?:^|[\s,>+~(:]):(?:not|is|where|has|global)\s*$/i.test(body.slice(Math.max(0, start - 24), start - 1))) return false;
						cssPseudoParens++;
					}
				} else if (ch === '=' || ch === '?' || ch === '&' || ch === '|') return false;
			}
			start--;
		}
		// Inspect forward from `.offline` until the opening `{` of its CSS rule.
		let pos = match.index + match[0].length;
		let foundBrace = false;
		bracketDepth = 0;
		let openParens = cssPseudoParens;
		while (pos < body.length) {
			const ch = body[pos];
			if (ch === '[') { bracketDepth++; pos++; continue; }
			if (ch === ']') { if (bracketDepth > 0) bracketDepth--; pos++; continue; }
			if (bracketDepth === 0) {
				if (ch === '{') { if (openParens !== 0) return false; foundBrace = true; break; }
				if (ch === '}' || ch === ';' || ch === '?' || ch === '=' || ch === '&' || ch === '|') return false;
				if (ch === '(') {
					if (!/(?:^|[\s,>+~(:]):(?:not|is|where|has|global|nth-[a-z-]+)\s*$/i.test(body.slice(Math.max(0, pos - 24), pos))) return false;
					openParens++;
				} else if (ch === ')') {
					if (openParens === 0) return false;
					openParens--;
				}
			}
			pos++;
		}
		if (!foundBrace) return false;
	}
	return true;
}

const UNSAFE_STYLE_BODY = new RegExp([
	/<[a-zA-Z!/]/.source,
	/\bconfigure\b/.source,
	/=>/.source,
	/(?<![\w$.-])offline\s*:/.source,
	/[{,]\s*offline\s*(?=[,}]|\/[/*])/.source,
	/['"`]offline['"`]\s*:/.source,
	/\[\s*['"`]offline['"`]\s*\]/.source,
	/\bexport\s+(?:const|let|var|async\s+function|function\*?)\s*offline(?![\w$])/.source,
	/\bexport\s*\{[^}]*(?<![\w$])offline(?![\w$])[^}]*\}/.source
].join('|'));

const TAG_OPEN_RE = /<([^\s"'=<>`/]+)(?=[\s/>])/y;
const TAG_CLOSE_RE = /<\/([^\s"'=<>`/]+)\s*>/y;
const IDENT_RE = /[\p{ID_Start}$_][\p{ID_Continue}$]*/yu;
const HTML_VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const STATEMENT_HEAD_WORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'default']);

/** @type {((source: string) => any) | null | undefined} */
let _cachedSvelteParse;

/**
 * Partition a `.svelte` file using `svelte/compiler` so top-level `<script>`
 * and `<style>` ranges match the Svelte compiler itself. Returns null when
 * `svelte/compiler` is unavailable or the file needs custom preprocessing.
 * @param {string} file
 * @param {string} source
 * @returns {{ code: string, scripts: string[], markup: string, unsafe?: boolean } | null}
 */
function _parseSvelteComponent(file, source) {
	/** @type {((source: string) => any) | null} */
	let svelteParse = null;
	if (isAbsolute(file)) {
		try { svelteParse = createRequire(file)('svelte/compiler').parse; } catch { /* fall back to local peer */ }
	}
	if (!svelteParse) {
		if (_cachedSvelteParse === undefined) {
			try { _cachedSvelteParse = createRequire(import.meta.url)('svelte/compiler').parse; }
			catch { _cachedSvelteParse = null; }
		}
		svelteParse = _cachedSvelteParse;
	}
	if (!svelteParse) return null;
	let ast;
	try { ast = svelteParse(source); } catch { return null; }
	for (const scriptNode of [ast.module, ast.instance]) {
		if (scriptNode && typeof scriptNode.start === 'number' && typeof scriptNode.content?.start === 'number') {
			const openTag = source.slice(scriptNode.start + 7, scriptNode.content.start);
			if (/(?:^|[\s/])src(?:\s*=|[\s/>])/i.test(openTag)) {
				return { code: source, scripts: [], markup: source, unsafe: true };
			}
		}
	}
	const cssContent = ast.css?.content;
	const code = cssContent && typeof cssContent.start === 'number' && typeof cssContent.end === 'number'
		? source.slice(0, cssContent.start) + source.slice(cssContent.end)
		: source;
	const blocks = [ast.module?.content, ast.instance?.content]
		.filter((content) => content && typeof content.start === 'number' && typeof content.end === 'number')
		.sort((a, b) => a.start - b.start);
	/** @type {string[]} */
	const scripts = [];
	/** @type {string[]} */
	const markupParts = [];
	let cursor = 0;
	for (const content of blocks) {
		if (content.start < cursor) return null;
		markupParts.push(source.slice(cursor, content.start));
		scripts.push(source.slice(content.start, content.end));
		cursor = content.end;
	}
	markupParts.push(source.slice(cursor));
	return { code, scripts, markup: markupParts.join('') };
}

/**
 * Skip a JS template literal starting at `start` (`source[start] === '`'`),
 * using `_skipSvelteBrace` for `${...}` interpolations so division vs regex
 * tracking stays consistent inside nested expressions.
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
function _skipBraceTemplate(source, start) {
	for (let i = start + 1; i < source.length; i++) {
		const ch = source[i];
		if (ch === '\\') { i++; continue; }
		if (ch === '`') return i;
		if (ch === '$' && source[i + 1] === '{') {
			const end = _skipSvelteBrace(source, i + 1);
			if (end < 0) return -1;
			i = end;
		}
	}
	return -1;
}

/**
 * Skip a balanced JS `{...}` expression starting at `start` (`source[start] === '{'`).
 * Tracks forward token state so division `/` vs regex literals stay accurate
 * across newlines, comments, strings, numbers, postfix `++`/`--`, TS `!`, and
 * statement-head parens. Returns the index of the matching `}`, or -1 if unclosed.
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
const BLOCK_AFTER_WORDS = new Set(['else', 'do']);

function _skipSvelteBrace(source, start) {
	let depth = 1;
	let regexAllowed = true;
	let lastWord = '';
	let prevDot = false;
	let prevHash = false;
	let sawNewline = false;
	let expectExprBrace = true;
	let atStmtStart = false;
	let lastWasStmtLabelCandidate = false;
	let exprKeywordBrace = false;
	let exprKeywordParenDepth = -1;
	/** @type {boolean[]} */
	const parenIsHead = [];
	/** @type {boolean[]} */
	const braceIsExpr = [];
	for (let i = start + 1; i < source.length; i++) {
		const ch = source[i];
		if (/\s/.test(ch)) {
			if (ch === '\n' || ch === '\r') sawNewline = true;
			continue;
		}
		if (ch === '/' && source[i + 1] === '/') {
			const nl = source.indexOf('\n', i + 2);
			if (nl < 0) return -1;
			sawNewline = true;
			i = nl;
			continue;
		}
		if (ch === '/' && source[i + 1] === '*') {
			const end = source.indexOf('*/', i + 2);
			if (end < 0) return -1;
			if (source.slice(i + 2, end).includes('\n')) sawNewline = true;
			i = end + 1;
			continue;
		}
		if (ch === '\'' || ch === '"') {
			let closed = false;
			for (let j = i + 1; j < source.length; j++) {
				if (source[j] === '\\') { j += (source[j + 1] === '\r' && source[j + 2] === '\n') ? 2 : 1; continue; }
				if (source[j] === ch) { i = j; closed = true; break; }
				if (source[j] === '\n') return -1;
			}
			if (!closed) return -1;
			regexAllowed = false;
			expectExprBrace = false;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '`') {
			const end = _skipBraceTemplate(source, i);
			if (end < 0) return -1;
			i = end;
			regexAllowed = false;
			expectExprBrace = false;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '/') {
			if (regexAllowed) {
				let inClass = false;
				let closed = false;
				for (let j = i + 1; j < source.length; j++) {
					const c = source[j];
					if (c === '\\') { j++; continue; }
					if (c === '\n') break;
					if (inClass) { if (c === ']') inClass = false; continue; }
					if (c === '[') inClass = true;
					else if (c === '/') { i = j; closed = true; break; }
				}
				if (closed) {
					while (i + 1 < source.length && /[a-z]/i.test(source[i + 1])) i++;
					regexAllowed = false;
					expectExprBrace = false;
					atStmtStart = false;
					lastWasStmtLabelCandidate = false;
					lastWord = '';
					prevDot = false;
					prevHash = false;
					sawNewline = false;
					continue;
				}
			}
			regexAllowed = true;
			expectExprBrace = true;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '{') {
			depth++;
			const keywordMatch = exprKeywordBrace && parenIsHead.length === exprKeywordParenDepth;
			const isExpr = expectExprBrace || keywordMatch;
			if (keywordMatch) { exprKeywordBrace = false; exprKeywordParenDepth = -1; }
			braceIsExpr.push(isExpr);
			regexAllowed = true;
			expectExprBrace = false;
			atStmtStart = !isExpr;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '}') {
			if (--depth === 0) return i;
			const wasExpr = braceIsExpr.pop() ?? false;
			regexAllowed = !wasExpr;
			expectExprBrace = false;
			atStmtStart = !wasExpr;
			lastWasStmtLabelCandidate = false;
			if (parenIsHead.length === exprKeywordParenDepth) { exprKeywordBrace = false; exprKeywordParenDepth = -1; }
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '(') {
			parenIsHead.push(!prevDot && !prevHash && STATEMENT_HEAD_WORDS.has(lastWord));
			regexAllowed = true;
			expectExprBrace = true;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === ')') {
			const isHead = parenIsHead.pop() ?? false;
			regexAllowed = isHead;
			expectExprBrace = false;
			atStmtStart = isHead;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === ']') {
			regexAllowed = false;
			expectExprBrace = false;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
			i++;
			if (sawNewline) regexAllowed = true;
			expectExprBrace = false;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '!') {
			if (source[i + 1] === '=' || sawNewline || regexAllowed) {
				regexAllowed = true;
				expectExprBrace = true;
			} else {
				expectExprBrace = false;
			}
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '=' && source[i + 1] === '>') {
			i++;
			regexAllowed = true;
			expectExprBrace = false;
			exprKeywordBrace = false;
			exprKeywordParenDepth = -1;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (/[0-9]/.test(ch)) {
			while (i + 1 < source.length && /[\w.]/.test(source[i + 1])) i++;
			regexAllowed = false;
			expectExprBrace = false;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		IDENT_RE.lastIndex = i;
		const ident = IDENT_RE.exec(source);
		if (ident) {
			const word = ident[0];
			i += word.length - 1;
			if (!prevDot && word === 'async') {
				regexAllowed = false;
				lastWasStmtLabelCandidate = atStmtStart;
				atStmtStart = false;
				lastWord = word;
				prevDot = false;
				sawNewline = false;
				continue;
			}
			if (!prevDot && (word === 'function' || word === 'class') && expectExprBrace) {
				exprKeywordBrace = true;
				exprKeywordParenDepth = parenIsHead.length;
			}
			if (!prevDot && word === 'await' && lastWord === 'for') {
				regexAllowed = true;
				expectExprBrace = false;
				atStmtStart = false;
				lastWasStmtLabelCandidate = false;
				prevDot = false;
				sawNewline = false;
				continue;
			}
			lastWasStmtLabelCandidate = !prevDot && atStmtStart;
			regexAllowed = !prevDot && REGEX_AFTER_WORDS.has(word);
			expectExprBrace = regexAllowed && !BLOCK_AFTER_WORDS.has(word);
			atStmtStart = !prevDot && BLOCK_AFTER_WORDS.has(word);
			lastWord = word;
			prevDot = false;
			sawNewline = false;
			continue;
		}
		if (ch === ':') {
			regexAllowed = true;
			expectExprBrace = !lastWasStmtLabelCandidate;
			atStmtStart = lastWasStmtLabelCandidate;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			prevDot = false;
			prevHash = false;
			sawNewline = false;
			continue;
		}
		if (ch === '.') {
			prevDot = true;
			prevHash = false;
			regexAllowed = true;
			expectExprBrace = false;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			sawNewline = false;
			continue;
		}
		if (ch === '#') {
			prevHash = true;
			prevDot = false;
			regexAllowed = true;
			expectExprBrace = true;
			atStmtStart = false;
			lastWasStmtLabelCandidate = false;
			lastWord = '';
			sawNewline = false;
			continue;
		}
		if (ch === ';') {
			if (parenIsHead.length === exprKeywordParenDepth) { exprKeywordBrace = false; exprKeywordParenDepth = -1; }
			atStmtStart = true;
		} else {
			atStmtStart = false;
		}
		regexAllowed = true;
		expectExprBrace = ch !== ';';
		lastWasStmtLabelCandidate = false;
		lastWord = '';
		prevDot = false;
		prevHash = false;
		sawNewline = false;
	}
	return -1;
}

/**
 * Scan from `<tagName` to its closing `>`, skipping quoted attributes and
 * `{...}` attribute expressions (including `{...}` inside quoted Svelte values).
 * Returns -1 if a bare `<` appears outside quotes/braces or the tag is unclosed.
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
function _skipOpeningTag(source, start) {
	for (let i = start + 1; i < source.length; i++) {
		const ch = source[i];
		if (ch === '>') return i;
		if (ch === '<') return -1;
		if (ch === '{') {
			const end = _skipSvelteBrace(source, i);
			if (end < 0) return -1;
			i = end;
			continue;
		}
		if (ch === '"' || ch === '\'') {
			let closed = false;
			for (let j = i + 1; j < source.length; j++) {
				if (source[j] === ch) { i = j; closed = true; break; }
				if (source[j] === '{') {
					const end = _skipSvelteBrace(source, j);
					if (end >= 0) { j = end; continue; }
				}
			}
			if (!closed) return -1;
		}
	}
	return -1;
}

/**
 * Skip YAML frontmatter at the start of an `.svx` file.
 * Returns the index after the closing `---` or `...` line, or -1 if absent/unclosed.
 * @param {string} source
 * @returns {number}
 */
function _skipSvxFrontmatter(source) {
	const open = /^---[ \t]*\r?\n/.exec(source);
	if (!open) return -1;
	let pos = open[0].length;
	while (pos < source.length) {
		const nextEnd = source.indexOf('\n', pos);
		const line = nextEnd < 0 ? source.slice(pos) : source.slice(pos, nextEnd);
		if (/^(?:---|\.\.\.)[ \t]*\r?$/.test(line)) return nextEnd < 0 ? source.length : nextEnd + 1;
		if (nextEnd < 0) return -1;
		pos = nextEnd + 1;
	}
	return -1;
}

/**
 * Skip a closed markdown fenced code block (``` or ~~~, including inside a `>`
 * blockquote or list item) in `.svx` starting at line start.
 * Returns -1 if not a closed fence.
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
/**
 * Linearly strip leading CommonMark blockquote markers (`[ ]{0,3}>[ \t]?`)
 * from `line`, returning the blockquote nesting depth and remaining text.
 * @param {string} line
 * @param {number} [maxQuotes]
 * @returns {{ quotes: number, rest: string }}
 */
function _stripBlockquotes(line, maxQuotes = Infinity) {
	let pos = 0;
	let quotes = 0;
	while (quotes < maxQuotes) {
		let spaces = 0;
		while (spaces < 3 && line[pos + spaces] === ' ') spaces++;
		if (line[pos + spaces] !== '>') break;
		pos += spaces + 1;
		if (line[pos] === ' ' || line[pos] === '\t') pos++;
		quotes++;
	}
	return { quotes, rest: line.slice(pos) };
}

/**
 * Check whether `text` starts with at least 4 columns of indentation (tab or spaces).
 * @param {string} text
 * @returns {boolean}
 */
function _isIndentedFourCols(text) {
	let col = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === ' ') col++;
		else if (text[i] === '\t') col += 4 - (col % 4);
		else break;
		if (col >= 4) return true;
	}
	return false;
}

/**
 * Skip a closed markdown fenced code block (``` or ~~~, including inside `>`
 * blockquotes or list items) in `.svx` starting at line start in linear time.
 * Returns -1 if not a closed fence.
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
function _skipSvxFence(source, start) {
	const lineEnd = source.indexOf('\n', start);
	if (lineEnd < 0) return -1;
	const firstLine = source.slice(start, lineEnd);
	const { quotes: quoteDepth, rest } = _stripBlockquotes(firstLine);
	let pos = 0;
	let inList = false;
	// Linearly consume optional nested list item markers (`- `, `* `, `+ `, `1. `).
	for (;;) {
		let spaces = 0;
		while (spaces < 3 && rest[pos + spaces] === ' ') spaces++;
		let p = pos + spaces;
		if (rest[p] === '-' || rest[p] === '+' || rest[p] === '*') {
			p++;
		} else {
			const digitStart = p;
			while (p < rest.length && rest[p] >= '0' && rest[p] <= '9') p++;
			if (p === digitStart || (rest[p] !== '.' && rest[p] !== ')')) break;
			p++;
		}
		if (rest[p] !== ' ' && rest[p] !== '\t') break;
		while (rest[p] === ' ' || rest[p] === '\t') p++;
		pos = p;
		inList = true;
	}
	let indent = 0;
	while (indent < 3 && rest[pos + indent] === ' ') indent++;
	pos += indent;
	const ch = rest[pos];
	if (ch !== '`' && ch !== '~') return -1;
	let len = 0;
	while (rest[pos + len] === ch) len++;
	if (len < 3) return -1;
	if (ch === '`' && rest.slice(pos + len).includes('`')) return -1;
	let cursor = lineEnd + 1;
	while (cursor < source.length) {
		const nextEnd = source.indexOf('\n', cursor);
		const line = nextEnd < 0 ? source.slice(cursor) : source.slice(cursor, nextEnd);
		const stripped = _stripBlockquotes(line, quoteDepth);
		if (stripped.quotes < quoteDepth) return -1;
		const body = stripped.rest;
		let closePos = 0;
		if (inList) {
			while (body[closePos] === ' ' || body[closePos] === '\t') closePos++;
		} else {
			while (closePos < 3 && body[closePos] === ' ') closePos++;
		}
		let closeLen = 0;
		while (body[closePos + closeLen] === ch) closeLen++;
		if (closeLen >= len && /^[ \t]*\r?$/.test(body.slice(closePos + closeLen))) {
			return nextEnd < 0 ? source.length : nextEnd + 1;
		}
		if (nextEnd < 0) return -1;
		cursor = nextEnd + 1;
	}
	return -1;
}

/**
 * Skip an inline markdown backtick code span in `.svx`.
 * Stops at blank lines or HTML script/style block boundaries.
 * @param {string} source
 * @param {number} start
 * @param {number} len
 * @returns {number}
 */
function _skipSvxCodeSpan(source, start, len) {
	let i = start + len;
	while (i < source.length) {
		if (source[i] === '\n') {
			if (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n')) return -1;
			if (/^[ \t]{0,3}<(?:script|style)\b/i.test(source.slice(i + 1, i + 16))) return -1;
		}
		if (source[i] === '`') {
			let run = 0;
			while (source[i + run] === '`') run++;
			if (run === len) return i + run;
			i += run;
			continue;
		}
		i++;
	}
	return -1;
}

/**
 * Find the next exact lowercase closing tag `</tagName ...>` starting at `from`.
 * @param {string} source
 * @param {string} tagName
 * @param {number} from
 * @returns {{ start: number, end: number } | null}
 */
function _findClosingTag(source, tagName, from) {
	const re = new RegExp(`</${tagName}\\s*>`, 'g');
	re.lastIndex = from;
	const match = re.exec(source);
	return match ? { start: match.index, end: match.index + match[0].length } : null;
}

/**
 * Partition a `.svelte` or `.svx` file into `code` (without verified top-level
 * `<style>` CSS bodies), extracted lowercase `<script>` bodies, and `markup`
 * (everything except extracted `<script>` bodies - opening tags and `<style>`
 * blocks remain in `markup` so no attribute or expression can ever be dropped).
 * @param {string} source
 * @param {boolean} isSvx
 * @returns {{ code: string, scripts: string[], markup: string }}
 */
function _scanComponentSource(source, isSvx) {
	/** @type {string[]} */
	const codeParts = [];
	/** @type {string[]} */
	const markupParts = [];
	/** @type {string[]} */
	const scripts = [];
	let codeStart = 0;
	let markupStart = 0;
	let tagDepth = 0;
	let blockDepth = 0;
	let svxAfterBlank = true;
	let svxInIndented = false;
	/** @type {string | null} */
	let rcdataTag = null;
	let i = 0;
	if (isSvx) {
		const fmEnd = _skipSvxFrontmatter(source);
		if (fmEnd > 0) i = fmEnd;
	}
	while (i < source.length) {
		if (rcdataTag) {
			if (source[i] === '{') {
				const end = _skipSvelteBrace(source, i);
				if (end < 0) break;
				i = end + 1;
				continue;
			}
			if (source[i] === '<' && source[i + 1] === '/') {
				TAG_CLOSE_RE.lastIndex = i;
				const close = TAG_CLOSE_RE.exec(source);
				if (close && close[1].toLowerCase() === rcdataTag) {
					rcdataTag = null;
					tagDepth = Math.max(0, tagDepth - 1);
					i = close.index + close[0].length;
					continue;
				}
			}
			i++;
			continue;
		}
		if (isSvx && (i === 0 || source[i - 1] === '\n')) {
			const nl = source.indexOf('\n', i);
			const line = nl < 0 ? source.slice(i) : source.slice(i, nl);
			const { rest: lineRest } = _stripBlockquotes(line);
			const isBlank = /^[ \t]*\r?$/.test(lineRest);
			if (isBlank) {
				svxAfterBlank = true;
				i = nl < 0 ? source.length : nl + 1;
				continue;
			}
			const isIndented = _isIndentedFourCols(lineRest);
			if ((svxAfterBlank || svxInIndented) && isIndented) {
				svxInIndented = true;
				svxAfterBlank = false;
				i = nl < 0 ? source.length : nl + 1;
				continue;
			}
			svxInIndented = false;
			svxAfterBlank = false;
			const fenceEnd = _skipSvxFence(source, i);
			if (fenceEnd > i) { i = fenceEnd; continue; }
		}
		if (isSvx && source[i] === '\\' && source[i + 1] === '`') {
			i += 2;
			continue;
		}
		if (isSvx && source[i] === '`') {
			let len = 0;
			while (source[i + len] === '`') len++;
			const spanEnd = _skipSvxCodeSpan(source, i, len);
			i = spanEnd > i ? spanEnd : i + len;
			continue;
		}
		if (source.startsWith('<!--', i)) {
			if (source[i + 4] === '>') { i += 5; continue; }
			if (source.startsWith('->', i + 4)) { i += 6; continue; }
			const close = source.indexOf('-->', i + 4);
			if (close < 0) break;
			i = close + 3;
			continue;
		}
		if (source[i] === '{') {
			const end = _skipSvelteBrace(source, i);
			if (end < 0) break;
			const trimmed = source.slice(i + 1, end).trimStart();
			if (trimmed[0] === '#') blockDepth++;
			else if (/^\/(?:if|each|await|key|snippet)\b/.test(trimmed)) blockDepth = Math.max(0, blockDepth - 1);
			i = end + 1;
			continue;
		}
		if (source[i] === '<') {
			if (source[i + 1] === '/') {
				TAG_CLOSE_RE.lastIndex = i;
				const close = TAG_CLOSE_RE.exec(source);
				if (close) {
					if (!HTML_VOID_ELEMENTS.has(close[1].toLowerCase())) tagDepth = Math.max(0, tagDepth - 1);
					i = close.index + close[0].length;
					continue;
				}
			}
			TAG_OPEN_RE.lastIndex = i;
			const open = TAG_OPEN_RE.exec(source);
			if (open) {
				const rawTag = open[1];
				const tagEnd = _skipOpeningTag(source, i);
				if (tagEnd < 0) { i++; continue; }
				const selfClosing = source[tagEnd - 1] === '/';
				if (rawTag === 'script') {
					const lineStart = source.lastIndexOf('\n', i - 1) + 1;
					const validLinePrefix = !isSvx || /^[ ]{0,3}$/.test(source.slice(lineStart, i));
					if (tagDepth === 0 && blockDepth === 0 && validLinePrefix) {
						if (/(?:^|[\s/])src(?:\s*=|[\s/>])/i.test(source.slice(i + 7, tagEnd + 1))) {
							return { code: source, scripts: [], markup: source, unsafe: true };
						}
						if (!selfClosing) {
							const close = _findClosingTag(source, 'script', tagEnd + 1);
							markupParts.push(source.slice(markupStart, tagEnd + 1));
							if (!close) {
								scripts.push(source.slice(tagEnd + 1));
								markupStart = source.length;
								break;
							}
							scripts.push(source.slice(tagEnd + 1, close.start));
							i = close.end;
							markupStart = close.start;
							continue;
						}
					} else if (!selfClosing && validLinePrefix) {
						const close = _findClosingTag(source, 'script', tagEnd + 1);
						if (close) { i = close.end; continue; }
					}
				}
				if (!selfClosing && rawTag === 'style') {
					const lineStart = source.lastIndexOf('\n', i - 1) + 1;
					const validLinePrefix = !isSvx || /^[ ]{0,3}$/.test(source.slice(lineStart, i));
					const close = validLinePrefix ? _findClosingTag(source, 'style', tagEnd + 1) : null;
					if (close) {
						if (tagDepth === 0 && blockDepth === 0) {
							const body = source.slice(tagEnd + 1, close.start);
							if (_isSafeStyleBody(body)) {
								// Keep the opening tag in `code` and keep the entire block in `markup`.
								codeParts.push(source.slice(codeStart, tagEnd + 1));
								codeStart = close.start;
							}
						}
						// Skip over any lowercase style block so CSS strings/comments cannot desync tagDepth.
						i = close.end;
						continue;
					}
				}
				const lowerTag = rawTag.toLowerCase();
				if (!selfClosing && !HTML_VOID_ELEMENTS.has(lowerTag)) {
					tagDepth++;
					if (rawTag === 'textarea' || rawTag === 'title') rcdataTag = rawTag;
				}
				i = tagEnd + 1;
				continue;
			}
		}
		i++;
	}
	if (codeStart < source.length) codeParts.push(source.slice(codeStart));
	if (markupStart < source.length) markupParts.push(source.slice(markupStart));
	return { code: codeParts.join(''), scripts, markup: markupParts.join('') };
}

/**
 * Whether one source file can configure the offline queue. Styles in a
 * Svelte component are ignored, so a `.offline` class does not count.
 * @param {string} file
 * @param {string} source
 * @returns {boolean}
 */
export function _sourceUsesOffline(file, source) {
	if (/\.d\.[cm]?ts$/.test(file)) return false;
	if (!/\.(?:svelte|svx)$/.test(file)) return OFFLINE_USAGE.test(source) || _uncertainConfigure(source, file);
	const isSvx = /\.svx$/i.test(file);
	const parsed = (!isSvx && _parseSvelteComponent(file, source)) || _scanComponentSource(source, isSvx);
	if (parsed.unsafe) return true;
	if (OFFLINE_USAGE.test(parsed.code)) return true;
	return _uncertainConfigure(parsed.scripts.join('\n'), file, parsed.markup, source);
}

/**
 * Whether the scan reads a file at this path below a scanned folder: a
 * source extension, not a declaration file, and no dependency or dot folder
 * on the way. The dev server's watcher applies the same rule.
 * @param {string} path Relative to the scanned folder
 * @returns {boolean}
 */
export function _scannedSourcePath(path) {
	const parts = path.split(/[\\/]/);
	if (parts.some((part) => part === '' || part === '..' || part === 'node_modules' || part.startsWith('.'))) return false;
	return SOURCE_EXTENSIONS.has(extname(path)) && !/\.d\.[cm]?ts$/.test(path);
}

/**
 * The files below `directory` that can configure the offline queue, as
 * paths relative to it with forward slashes. Symbolic links are followed
 * once each; a file reached through a link is named by its path through it.
 * @param {string} directory
 * @param {boolean} [first] Stop at the first match
 * @param {(real: string) => boolean} [skip] Real folders never read, even through a link
 * @param {() => void} [uncertain] Called when a relevant path cannot be read
 * @returns {string[]}
 */
export function _offlineSourceFiles(directory, first = false, skip, uncertain) {
	/** @type {string[]} */
	const found = [];
	const seen = new Set();
	const pending = [directory];
	while (pending.length > 0) {
		const current = /** @type {string} */ (pending.pop());
		let real;
		try { real = realpathSync(current); }
		catch (error) {
			if (current !== directory || error?.code !== 'ENOENT') uncertain?.();
			continue;
		}
		if (seen.has(real) || skip?.(real)) continue;
		seen.add(real);
		let entries;
		try { entries = readdirSync(current, { withFileTypes: true }); }
		catch { uncertain?.(); continue; }
		for (const entry of entries) {
			if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
			const path = join(current, entry.name);
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try { const stat = statSync(path); isDirectory = stat.isDirectory(); isFile = stat.isFile(); }
				catch { uncertain?.(); continue; }
			}
			if (isDirectory) pending.push(path);
			else if (isFile && _scannedSourcePath(entry.name)) {
				let source;
				try { source = readFileSync(path, 'utf8'); }
				catch { uncertain?.(); continue; }
				if (!_sourceUsesOffline(path, source)) continue;
				found.push(relative(directory, path).split(sep).join('/'));
				if (first) return found;
			}
		}
	}
	return found.sort();
}

/**
 * Resolves installed packages the way Node does, from the nearest
 * `node_modules/<name>` walking up, and names each by its real folder. Each
 * `node_modules` folder is listed once per scan and each link resolved once,
 * instead of probing the disk for every dependency at every level.
 */
function _packageResolver() {
	/** @type {Map<string, Map<string, import('fs').Dirent> | null>} */
	const listings = new Map();
	/** @type {Map<string, string>} */
	const reals = new Map();
	/** @param {string} directory */
	const list = (directory) => {
		let listing = listings.get(directory);
		if (listing === undefined) {
			try { listing = new Map(readdirSync(directory, { withFileTypes: true }).map((entry) => [entry.name, entry])); }
			catch { listing = null; }
			listings.set(directory, listing);
		}
		return listing;
	};
	/** @param {string} directory */
	const real = (directory) => {
		let path = reals.get(directory);
		if (path === undefined) {
			path = _realpath(directory);
			reals.set(directory, path);
		}
		return path;
	};
	/**
	 * @param {string} name
	 * @param {string} from A real folder
	 * @returns {string | null}
	 */
	return (name, from) => {
		const slash = name.indexOf('/');
		for (let directory = from; ;) {
			const modules = join(directory, 'node_modules');
			const parent = slash === -1 ? modules : join(modules, name.slice(0, slash));
			const entry = list(parent)?.get(slash === -1 ? name : name.slice(slash + 1));
			if (entry && (entry.isDirectory() || entry.isSymbolicLink())) {
				const path = join(parent, entry.name);
				return entry.isSymbolicLink() ? real(path) : join(real(parent), entry.name);
			}
			const up = dirname(directory);
			if (up === directory) return null;
			directory = up;
		}
	};
}

/** @param {string} path */
function _realpath(path) {
	try { return realpathSync(path); }
	catch { return resolve(path); }
}

/**
 * Whether `path` is `directory` or lies below it.
 * @param {string} directory
 * @param {string} path
 */
function _within(directory, path) {
	const inside = relative(directory, path);
	return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
}

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/**
 * The app's package: the nearest folder at or above `root` with a manifest.
 * @param {string} root
 * @returns {{ directory: string, manifestPath: string, manifest: any } | null}
 */
function _appPackage(root) {
	for (let directory = resolve(root); ;) {
		const manifestPath = join(directory, 'package.json');
		if (existsSync(manifestPath)) {
			try { return { directory: _realpath(directory), manifestPath: _realpath(manifestPath), manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) }; }
			catch { return null; }
		}
		const up = dirname(directory);
		if (up === directory) return null;
		directory = up;
	}
}

/**
 * What the app's dependencies are made of: the real folders of the packages
 * it depends on, directly or through other packages, that themselves depend
 * on svelte-realtime (such a package can call `configure()` for the app); the
 * files that change when the dependencies do (the app's manifest and the
 * lockfile of its workspace); and whether Yarn Plug'n'Play installed them,
 * which leaves no node_modules folder to read. Dependencies resolve the way
 * Node resolves them, so a workspace package the app does not depend on, or
 * the app's own link in a workspace, never counts, and pnpm's nested copies
 * do.
 * @param {string} root
 * @returns {{ app: string | null, dependents: string[], files: string[], uncertain: boolean }}
 */
function _dependencies(root) {
	const app = _appPackage(root);
	/** @type {string[]} */
	const dependents = [];
	/** @type {string[]} */
	const files = [];
	let pnp = !!process.versions.pnp;
	if (app === null) return { app: null, dependents, files, uncertain: true };
	files.push(app.manifestPath);
	for (let directory = app.directory; ;) {
		if (existsSync(join(directory, '.pnp.cjs')) || existsSync(join(directory, '.pnp.js'))) pnp = true;
		const lockfile = LOCKFILES.find((name) => existsSync(join(directory, name)));
		if (lockfile) { files.push(join(directory, lockfile)); break; }
		const up = dirname(directory);
		if (up === directory) break;
		directory = up;
	}
	const appReal = app.directory;
	let uncertain = pnp;
	const resolvePackage = _packageResolver();
	const visited = new Set([appReal]);
	/** @type {Array<{ directory: string, manifest: any, fields: string[] }>} */
	const pending = [{ directory: appReal, manifest: app.manifest, fields: ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] }];
	while (pending.length > 0) {
		const { directory, manifest, fields } = /** @type {(typeof pending)[number]} */ (pending.pop());
		/** @type {Set<string>} */
		const names = new Set();
		for (const field of fields) {
			if (manifest && typeof manifest[field] === 'object' && manifest[field] !== null) {
				for (const name of Object.keys(manifest[field])) names.add(name);
			}
		}
		for (const name of names) {
			if (name === 'svelte-realtime') continue;
			const real = resolvePackage(name, directory);
			if (real === null) {
				if ((Object.hasOwn(manifest.dependencies ?? {}, name) ||
					(fields.includes('devDependencies') && Object.hasOwn(manifest.devDependencies ?? {}, name))) &&
					!Object.hasOwn(manifest.optionalDependencies ?? {}, name)) uncertain = true;
				continue;
			}
			if (visited.has(real)) continue;
			visited.add(real);
			let child;
			try { child = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')); }
			catch { uncertain = true; continue; }
			if (!child || child.name === 'svelte-realtime') continue;
			const declares = ['dependencies', 'peerDependencies', 'optionalDependencies']
				.some((field) => child[field] && typeof child[field] === 'object' && Object.hasOwn(child[field], 'svelte-realtime'));
			// A package that holds the app, such as a workspace root, would
			// read the app's own build output.
			if (declares && !_within(real, appReal)) dependents.push(real);
			pending.push({ directory: real, manifest: child, fields: ['dependencies', 'optionalDependencies', 'peerDependencies'] });
		}
	}
	return { app: appReal, dependents: dependents.sort(), files, uncertain };
}

/**
 * The real folders of the packages the app at `root` depends on that depend
 * on svelte-realtime.
 * @param {string} root
 * @returns {string[]}
 */
export function _realtimeDependents(root) {
	return _dependencies(root).dependents;
}

/**
 * What can configure the client offline queue in the project at `root`: the
 * matching files under `src/`, whether a package the app depends on that
 * uses svelte-realtime has an offline configuration, and the files and
 * folders whose changes can change that answer. Under Yarn Plug'n'Play the
 * dependencies cannot be read, so they count as configuring the queue.
 * @param {string} root
 * @param {string[]} [additionalHtml] Framework templates read by the browser build
 * @returns {{ sourceFiles: string[], dependents: boolean, dependentFolders: string[], watchFiles: string[] }}
 */
export function _offlineUsage(root, additionalHtml = []) {
	const entries = [...new Set([join(resolve(root), 'index.html'), ...additionalHtml])];
	let sourceUncertain = entries.some(entry => _uncertainHtmlEntry(entry, root, additionalHtml.includes(entry)));
	const sourceFiles = _offlineSourceFiles(join(resolve(root), 'src'), false, undefined, () => { sourceUncertain = true; });
	const { app, dependents: dependentFolders, files, uncertain } = _dependencies(root);
	let dependents = uncertain || sourceUncertain;
	for (const directory of dependentFolders) {
		if (dependents) break;
		// A link inside the package can lead into the app and its build output.
		const skip = app === null ? undefined : (/** @type {string} */ real) => _within(app, real) && !_within(directory, real);
		if (_offlineSourceFiles(directory, true, skip, () => { dependents = true; }).length > 0) dependents = true;
	}
	return { sourceFiles, dependents, dependentFolders, watchFiles: [...files, ...entries] };
}

/**
 * Whether the project at `root` can configure the client offline queue.
 * @param {string} root
 * @returns {boolean}
 */
export function _projectUsesOffline(root) {
	const usage = _offlineUsage(root);
	return usage.sourceFiles.length > 0 || usage.dependents;
}
