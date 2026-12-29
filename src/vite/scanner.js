// @ts-check
import { parse } from '@babel/parser';
import { _validSegmentReVite } from './patterns.js';
import { _warnedExports } from './source-cache.js';

/**
 * Literal imports and re-exports that survive TypeScript erasure, including
 * lazy imports. Text in comments and examples is not a dependency.
 * @param {string} source
 * @param {(node: any) => void} [dynamic]
 * @returns {Set<string>}
 */
export function _runtimeImports(source, dynamic) {
	const ids = new Set();
	const { program } = parse(source, { sourceType: 'module', plugins: ['typescript'], createImportExpressions: true });
	/** @type {any[]} */
	const pending = [program];
	while (pending.length) {
		const node = pending.pop();
		if (node.type === 'ImportExpression') dynamic?.(node);
		if (node.source?.type === 'StringLiteral' && node.importKind !== 'type' && node.exportKind !== 'type') {
			if (!node.specifiers?.length || node.specifiers.some((/** @type {any} */ spec) => spec.importKind !== 'type' && spec.exportKind !== 'type')) {
				ids.add(node.source.value);
			}
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) {
				for (const child of value) if (child?.type) pending.push(child);
			} else if (value?.type) pending.push(value);
		}
	}
	return ids;
}

/**
 * Keep the literal import visible to Vite. Its promise must start only after
 * setup, before even the first read of the module's namespace.
 * @param {string} code
 */
export function _holdLiveImports(code) {
	if (!/\bimport\s*[(\/]/.test(code) || (!code.includes('$live/') && !code.includes('\\'))) return null;
	/** @type {{start: number, end: number}[]} */
	const imports = [];
	try {
		_runtimeImports(code, node => {
			// Options may contain await, yield or another import. They must
			// keep their original evaluation order and lexical scope.
			if (node.options || node.phase) return;
			const src = node.source;
			const name = src.type === 'StringLiteral' ? src.value :
				src.type === 'TemplateLiteral' && !src.expressions.length ? src.quasis[0].value.cooked : null;
			if (name?.startsWith('$live/') && !/\.shared(\.[jt]s)?$/.test(name)) imports.push(node);
		});
	} catch { return null; } // Vite reports syntax errors.
	if (!imports.length) return null;
	let helper = '__importLiveModule';
	while (code.includes(helper)) helper += '_';
	for (const { start, end } of imports.sort((a, b) => b.start - a.start)) {
		code = code.slice(0, start) + helper + '(() => ' + code.slice(start, end) + ')' + code.slice(end);
	}
	return code + "\nimport { __importLive as " + helper + " } from 'svelte-realtime/server';\n";
}

/** Words that an export list can give as a name, but that no variable of a module can have. */
const _RESERVED = new Set(('arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for '
	+ 'function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try '
	+ 'typeof var void while with yield').split(' '));

/** Whether a page can import a stub of this name. @param {string} name */
export const _isStubName = (name) => _validSegmentReVite.test(name) && !/^\d/.test(name) && !_RESERVED.has(name);

/**
 * Check if an export can have a path and a stub under this name. Warn once per name if not.
 * @param {string} name
 * @param {string} filePath
 * @returns {boolean}
 */
export function _isValidExportName(name, filePath) {
	if (_isStubName(name)) return true;
	const warnKey = filePath + ':' + name;
	if (!_warnedExports.has(warnKey)) {
		_warnedExports.add(warnKey);
		const reason = _validSegmentReVite.test(name) ? 'cannot be the name of a variable, which its stub needs'
			: 'contains characters not allowed in RPC paths (only a-z, A-Z, 0-9, _ are valid)';
		console.warn(`[svelte-realtime] ${filePath}: export '${name}' ${reason} - skipped\n  See: https://svti.me/rpc`);
	}
	return false;
}

/**
 * Scan source for live exports with names that aren't valid path segments and warn about them.
 * @param {string} source
 * @param {string} filePath
 * @param {Set<string>} [alreadyHandled]
 */
export function _warnUnsafeExports(source, filePath, alreadyHandled) {
	const re = /export\s+const\s+([\w$]+)\s*=\s*live[\s.(]/g;
	let m;
	while ((m = re.exec(source)) !== null) {
		const n = m[1];
		if (alreadyHandled && alreadyHandled.has(n)) continue;
		_isValidExportName(n, filePath);
	}
}

/**
 * Read a string literal (', ", or `) starting at position `start` in `s`.
 * The character at `start` must be the opening quote.
 * Returns the decoded content between the quotes with standard JS escape
 * sequences resolved (\n, \t, \r, \b, \f, \v, \0, \\, \', \", \`,
 * \xNN, \uXXXX, \u{XXXXX}, and line continuations).
 * For backtick strings with `${...}` interpolation, returns null and emits
 * a build warning so the user knows why defaults were used.
 * @param {string} s
 * @param {number} start
 * @returns {{ value: string, end: number } | null}
 */
export function _readStringLiteral(s, start) {
	const q = s[start];
	if (q !== '\'' && q !== '"' && q !== '`') return null;
	let result = '';
	for (let j = start + 1; j < s.length; j++) {
		const ch = s[j];
		if (ch === '\\') {
			const next = s[j + 1];
			if (next === undefined) break; // trailing backslash
			// Line continuation: backslash followed by newline (skip both)
			if (next === '\n') { j++; continue; }
			if (next === '\r') { j++; if (s[j + 1] === '\n') j++; continue; }
			// Single-character escapes
			if (next === '\\') { result += '\\'; j++; }
			else if (next === '\'') { result += '\''; j++; }
			else if (next === '"') { result += '"'; j++; }
			else if (next === '`') { result += '`'; j++; }
			else if (next === 'n') { result += '\n'; j++; }
			else if (next === 't') { result += '\t'; j++; }
			else if (next === 'r') { result += '\r'; j++; }
			else if (next === 'b') { result += '\b'; j++; }
			else if (next === 'f') { result += '\f'; j++; }
			else if (next === 'v') { result += '\v'; j++; }
			else if (next === '0' && !/[0-9]/.test(s[j + 2] || '')) { result += '\0'; j++; }
			// \xNN - two hex digits
			else if (next === 'x') {
				const hex = s.slice(j + 2, j + 4);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					result += String.fromCharCode(parseInt(hex, 16));
					j += 3;
				} else { result += next; j++; }
			}
			// \uXXXX - four hex digits
			else if (next === 'u' && s[j + 2] !== '{') {
				const hex = s.slice(j + 2, j + 6);
				if (/^[0-9a-fA-F]{4}$/.test(hex)) {
					result += String.fromCharCode(parseInt(hex, 16));
					j += 5;
				} else { result += next; j++; }
			}
			// \u{XXXXX} - unicode code point
			else if (next === 'u' && s[j + 2] === '{') {
				const close = s.indexOf('}', j + 3);
				if (close > j + 2) {
					const hex = s.slice(j + 3, close);
					if (/^[0-9a-fA-F]+$/.test(hex)) {
						result += String.fromCodePoint(parseInt(hex, 16));
						j = close;
					} else { result += next; j++; }
				} else { result += next; j++; }
			}
			else { result += next; j++; }
			continue;
		}
		if (ch === q) return { value: result, end: j };
		// For backtick strings, interpolation cannot be statically analyzed --
		// throw a build error so codegen never silently emits wrong defaults.
		if (q === '`' && ch === '$' && s[j + 1] === '{') {
			const snippet = s.slice(start, Math.min(start + 40, s.length)).replace(/\n/g, '\\n');
			throw new Error(
				`[svelte-realtime] Template literal with interpolation cannot be statically analyzed: ${snippet}... - use a plain string ('...' or "...") instead\n  See: https://svti.me/vite`
			);
		}
		result += ch;
	}
	return null; // unterminated
}

/**
 * Shared syntax skipper for all JS/TS source scanners.
 * From position `i` in `s`, if the current character starts a string (including
 * template literals with `${...}` interpolation), regex literal, or comment,
 * returns the index of the last character consumed so the caller can resume at
 * `i + 1`. Returns -1 if the character at `i` is not a skippable construct.
 *
 * Template literals are handled with brace-depth tracking so `${expr}` inside
 * the template does not end the skip prematurely.
 *
 * @param {string} s
 * @param {number} i
 * @returns {number} New index (last char consumed), or -1 if nothing was skipped
 */
export function _skipNonCode(s, i) {
	const ch = s[i];

	// Single / double quoted strings. An unescaped line break ends one: the
	// string is malformed, and the next line is code again.
	if (ch === '\'' || ch === '"') {
		for (let j = i + 1; j < s.length; j++) {
			// A backslash before CRLF continues the line over both characters.
			if (s[j] === '\\') { j += (s[j + 1] === '\r' && s[j + 2] === '\n') ? 2 : 1; continue; }
			if (s[j] === ch) return j;
			if (s[j] === '\n') return j - 1;
		}
		return s.length - 1;
	}

	// Template literals. Each ${...} is code, read with this same skipper, so
	// a nested template or a string holding a brace inside it stays balanced.
	if (ch === '`') return _skipTemplate(s, i);

	// Line comments
	if (ch === '/' && s[i + 1] === '/') {
		const nl = s.indexOf('\n', i + 2);
		return nl === -1 ? s.length - 1 : nl;
	}

	// Block comments
	if (ch === '/' && s[i + 1] === '*') {
		const end = s.indexOf('*/', i + 2);
		return end === -1 ? s.length - 1 : end + 1;
	}

	// Regex literals. A `/` where an expression can start opens one; after a
	// value it divides. A `/` inside a character class does not close it.
	if (ch === '/' && s[i + 1] !== '/' && s[i + 1] !== '*' && _regexCanStart(s, i)) {
		let inClass = false;
		for (let j = i + 1; j < s.length; j++) {
			const c = s[j];
			if (c === '\\') { j++; continue; }
			if (c === '\n') break; // malformed - give up
			if (inClass) { if (c === ']') inClass = false; continue; }
			if (c === '[') inClass = true;
			else if (c === '/') return j;
		}
	}

	return -1;
}

/**
 * The index of the backtick that closes the template literal opened at `i`.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function _skipTemplate(s, i) {
	for (let j = i + 1; j < s.length; j++) {
		const c = s[j];
		if (c === '\\') { j++; continue; }
		if (c === '`') return j;
		if (c === '$' && s[j + 1] === '{') {
			let depth = 0;
			for (j += 2; j < s.length; j++) {
				const skip = _skipNonCode(s, j);
				if (skip >= 0) { j = skip; continue; }
				if (s[j] === '{') depth++;
				else if (s[j] === '}') { if (depth === 0) break; depth--; }
			}
		}
	}
	return s.length - 1;
}

/** Keywords after which an expression, and so a regex literal, can start. */
const _REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'default']);

/** Characters that end a value a `/` can divide. */
const _VALUE_END = /[\w$)\]]/;

/**
 * Can a regex literal start at the `/` at `i`? The token before it on the same
 * line decides. After a value - a name, a number, `)` or `]`, a postfix `++` /
 * `--` or a TypeScript `!` - the `/` divides (`total / 4`), except after the
 * `)` of an `if` / `while` / `for` head or after a keyword such as `return`;
 * after an operator, an opening bracket or a comma it opens a regex. A `/` that
 * starts its line opens one too: a division is written at the end of the line
 * before, and that line may end in a comment rather than an operand.
 * @param {string} s
 * @param {number} i
 * @returns {boolean}
 */
function _regexCanStart(s, i) {
	let k = i - 1;
	while (k >= 0 && (s[k] === ' ' || s[k] === '\t')) k--;
	if (k < 0 || s[k] === '\n' || s[k] === '\r') return true;
	const prev = s[k];
	if (prev === ']') return false;
	if (prev === ')') return _closesStatementHead(s, k);
	if (prev === '!') return !(k > 0 && _VALUE_END.test(s[k - 1]));
	if ((prev === '+' || prev === '-') && s[k - 1] === prev) return !(k > 1 && _VALUE_END.test(s[k - 2]));
	if (!/[\w$]/.test(prev)) return true;
	let start = k;
	while (start > 0 && /[\w$]/.test(s[start - 1])) start--;
	// `stats.in / total`: a property named like a keyword is a value.
	if (start > 0 && s[start - 1] === '.') return false;
	return _REGEX_AFTER_WORDS.has(s.slice(start, k + 1));
}

/**
 * Does the `)` at `k` close the head of an `if`, `while`, `for` or `with`
 * statement, after which a new statement (and so a regex) can start?
 * @param {string} s
 * @param {number} k
 * @returns {boolean}
 */
function _closesStatementHead(s, k) {
	let depth = 0;
	for (let j = k; j >= 0; j--) {
		if (s[j] === ')') depth++;
		else if (s[j] === '(' && --depth === 0) {
			let w = j - 1;
			while (w >= 0 && /\s/.test(s[w])) w--;
			let b = w;
			while (b >= 0 && /[\w$]/.test(s[b])) b--;
			const word = s.slice(b + 1, w + 1);
			return (word === 'if' || word === 'while' || word === 'for' || word === 'with') && (b < 0 || s[b] !== '.');
		}
	}
	return false;
}

/**
 * Find the index of the closing `}` matching the `{` at `openIdx`. Tracks
 * string literals (skipping their contents) and line/block comments.
 * Returns -1 if no match. Used by the topics registry parser.
 * @param {string} s
 * @param {number} openIdx
 * @returns {number}
 */
/**
 * Given `s[i]` is a string-opening quote (', ", or `), return the index
 * of the matching closing quote/backtick. Tracks `${...}` interpolation
 * depth inside template literals so embedded braces don't terminate the
 * surrounding scope. Used by every lookahead that scans top-level
 * structure of a defineTopics call.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
export function _skipStringContent(s, i) {
	const q = s[i];
	if (q === '\'' || q === '"') {
		let j = i + 1;
		while (j < s.length && s[j] !== q) {
			if (s[j] === '\\') j++;
			j++;
		}
		return j;
	}
	if (q === '`') {
		let j = i + 1;
		while (j < s.length && s[j] !== '`') {
			if (s[j] === '\\') { j += 2; continue; }
			if (s[j] === '$' && s[j + 1] === '{') {
				let d = 1;
				j += 2;
				while (j < s.length && d > 0) {
					if (s[j] === '{') d++;
					else if (s[j] === '}') { d--; if (d === 0) break; }
					j++;
				}
			}
			j++;
		}
		return j;
	}
	return i;
}

export function _findMatchingBrace(s, openIdx) {
	let depth = 1;
	let i = openIdx + 1;
	while (i < s.length) {
		const ch = s[i];
		if (ch === '/' && s[i + 1] === '/') {
			while (i < s.length && s[i] !== '\n') i++;
			continue;
		}
		if (ch === '/' && s[i + 1] === '*') {
			i += 2;
			while (i < s.length - 1 && !(s[i] === '*' && s[i + 1] === '/')) i++;
			i += 2;
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') {
			i = _skipStringContent(s, i) + 1;
			continue;
		}
		if (ch === '{') depth++;
		else if (ch === '}') { depth--; if (depth === 0) return i; }
		i++;
	}
	return -1;
}

/**
 * Parse a template literal starting at `start` (the backtick), substituting
 * `${expr}` interpolations with `{argN}` (where N is the index of `expr` in
 * `params`) or `{argX}` if the expression isn't a simple parameter reference.
 * Returns { pattern, end } where `end` is the index of the closing backtick.
 * Returns null on unterminated input.
 * @param {string} s
 * @param {number} start
 * @param {string[]} params
 * @returns {{ pattern: string, end: number } | null}
 */
export function _extractTemplatePattern(s, start, params) {
	if (s[start] === '\'' || s[start] === '"') {
		const lit = _readStringLiteral(s, start);
		return lit ? { pattern: lit.value, end: lit.end } : null;
	}
	if (s[start] !== '`') return null;
	let result = '';
	let i = start + 1;
	while (i < s.length) {
		const ch = s[i];
		if (ch === '`') return { pattern: result, end: i };
		if (ch === '\\') {
			const next = s[i + 1];
			if (next === 'n') result += '\n';
			else if (next === 't') result += '\t';
			else if (next === '\\') result += '\\';
			else if (next === '`') result += '`';
			else if (next === '$') result += '$';
			else if (next !== undefined) result += next;
			i += 2;
			continue;
		}
		if (ch === '$' && s[i + 1] === '{') {
			let depth = 1;
			let j = i + 2;
			while (j < s.length && depth > 0) {
				if (s[j] === '{') depth++;
				else if (s[j] === '}') { depth--; if (depth === 0) break; }
				j++;
			}
			if (depth !== 0) return null;
			const expr = s.slice(i + 2, j).trim();
			const idx = params.indexOf(expr);
			result += idx >= 0 ? '{arg' + idx + '}' : '{argX}';
			i = j + 1;
			continue;
		}
		result += ch;
		i++;
	}
	return null;
}

/**
 * Parse an arrow function value of a defineTopics entry, returning the
 * static template pattern of its return expression. Handles concise-body
 * arrows and single-return block bodies, with simple-string and template
 * literal returns. Returns null for shapes outside that envelope (the
 * registry just skips them; warnings only fire for confidently parsed
 * entries).
 * @param {string} body
 * @param {number} start
 * @returns {{ pattern: string, end: number } | null}
 */
export function _parseArrowReturnTemplate(body, start) {
	let i = start;
	if (body.slice(i, i + 6) === 'async ') i += 6;
	while (i < body.length && /\s/.test(body[i])) i++;
	const params = [];
	if (body[i] === '(') {
		let depth = 1;
		const pStart = i + 1;
		let j = i + 1;
		while (j < body.length && depth > 0) {
			if (body[j] === '(') depth++;
			else if (body[j] === ')') { depth--; if (depth === 0) break; }
			j++;
		}
		if (depth !== 0) return null;
		const paramStr = body.slice(pStart, j).trim();
		if (paramStr) {
			for (const p of paramStr.split(',').map(s => s.trim())) {
				const m = p.match(/^([\w$]+)/);
				if (m) params.push(m[1]);
			}
		}
		i = j + 1;
	} else if (/[\w$]/.test(body[i])) {
		const pStart = i;
		while (i < body.length && /[\w$]/.test(body[i])) i++;
		params.push(body.slice(pStart, i));
	} else {
		return null;
	}
	while (i < body.length && /\s/.test(body[i])) i++;
	if (body.slice(i, i + 2) !== '=>') return null;
	i += 2;
	while (i < body.length && /\s/.test(body[i])) i++;
	let hasOuterParen = false;
	if (body[i] === '(') {
		hasOuterParen = true;
		i++;
		while (i < body.length && /\s/.test(body[i])) i++;
	}
	if (body[i] === '{') {
		const blockEnd = _findMatchingBrace(body, i);
		if (blockEnd < 0) return null;
		const blockBody = body.slice(i + 1, blockEnd);
		const retIdx = blockBody.search(/(?:^|\s)return\s+/);
		if (retIdx < 0) return null;
		const afterReturn = blockBody.indexOf('return', retIdx) + 6;
		let rs = afterReturn;
		while (rs < blockBody.length && /\s/.test(blockBody[rs])) rs++;
		if (blockBody[rs] !== '\'' && blockBody[rs] !== '"' && blockBody[rs] !== '`') return null;
		const lit = _extractTemplatePattern(blockBody, rs, params);
		if (!lit) return null;
		return { pattern: lit.pattern, end: blockEnd };
	}
	if (body[i] !== '\'' && body[i] !== '"' && body[i] !== '`') return null;
	const lit = _extractTemplatePattern(body, i, params);
	if (!lit) return null;
	let endIdx = lit.end;
	if (hasOuterParen) {
		let k = endIdx + 1;
		while (k < body.length && /\s/.test(body[k])) k++;
		if (body[k] === ')') endIdx = k;
	}
	return { pattern: lit.pattern, end: endIdx };
}

// - Declarations outside code -------------------------------------------------

// `export` where it starts a declaration. A value such as 'features:export',
// `{ key: 'export' }` or `${o.export}` is not one and is never touched.
const _EXPORT_DECL_RE = /\bexport(?=\s+(?:const|let|var|function|class|async|default|type|interface|enum)\b|\s*[{*])/g;
const _LIVE_DECL_AFTER_RE = /^export\s+const\s+([\w$]+)\s*=\s*live\b/;

/**
 * Comment, string and template-text ranges of `s` up to `limit`, in order, as
 * [start, end, kind] with kind 'c' for a comment and 's' for string text. The
 * code inside a template's `${...}` is not a range.
 * @param {string} s
 * @param {number} limit
 * @returns {Array<[number, number, string]>}
 */
function _nonCodeRanges(s, limit) {
	/** @type {Array<[number, number, string]>} */
	const out = [];
	for (let i = 0; i <= limit && i < s.length; i++) {
		if (s[i] === '`') { i = _templateRanges(s, i, out); continue; }
		const end = _skipNonCode(s, i);
		if (end < 0) continue;
		out.push([i, end, s[i] === '/' && (s[i + 1] === '/' || s[i + 1] === '*') ? 'c' : 's']);
		i = end;
	}
	return out;
}

/**
 * Push the text ranges of the template literal opened at `i`, and the ranges
 * inside its `${...}` code; return the index of its closing backtick.
 * @param {string} s
 * @param {number} i
 * @param {Array<[number, number, string]>} out
 * @returns {number}
 */
function _templateRanges(s, i, out) {
	let start = i;
	for (let j = i + 1; j < s.length; j++) {
		const c = s[j];
		if (c === '\\') { j++; continue; }
		if (c === '`') { out.push([start, j, 's']); return j; }
		if (c === '$' && s[j + 1] === '{') {
			out.push([start, j - 1, 's']);
			let depth = 0;
			for (j += 2; j < s.length; j++) {
				if (s[j] === '`') { j = _templateRanges(s, j, out); continue; }
				const skip = _skipNonCode(s, j);
				if (skip >= 0) {
					out.push([j, skip, s[j] === '/' && (s[j + 1] === '/' || s[j + 1] === '*') ? 'c' : 's']);
					j = skip;
					continue;
				}
				if (s[j] === '{') depth++;
				else if (s[j] === '}') { if (depth === 0) break; depth--; }
			}
			start = j + 1;
		}
	}
	out.push([start, s.length - 1, 's']);
	return s.length - 1;
}

/**
 * Hide each declaration-starting `export` that sits inside a comment or
 * string text, by replacing it with `_xport` (same length, so offsets keep).
 * Nothing is scanned when the source has no such `export`. A live export
 * hidden as string text at the start of its line is more likely a quote the
 * scanner misread than a quoted declaration, so it is reported once per
 * module and name (only when `file` names the module, as `_liveSource` does).
 * @param {string} source
 * @param {string} [file]
 * @returns {string}
 */
export function _hideNonCodeExports(source, file) {
	/** @type {number[]} */
	const words = [];
	_EXPORT_DECL_RE.lastIndex = 0;
	let m;
	while ((m = _EXPORT_DECL_RE.exec(source)) !== null) words.push(m.index);
	if (words.length === 0) return source;
	const ranges = _nonCodeRanges(source, words[words.length - 1]);
	/** @type {number[]} */
	const hidden = [];
	let r = 0;
	for (const at of words) {
		while (r < ranges.length && ranges[r][1] < at) r++;
		if (r >= ranges.length || ranges[r][0] > at) continue;
		hidden.push(at);
		if (file && ranges[r][2] === 's' && (at === 0 || source[at - 1] === '\n')) {
			const decl = _LIVE_DECL_AFTER_RE.exec(source.slice(at, at + 200));
			// Shares the unsafe-export warning set, so it is cleared with it.
			const key = 'hidden-export\0' + file.replace(/\\/g, '/') + '\0' + (decl ? decl[1] : '');
			if (decl && !_warnedExports.has(key)) {
				_warnedExports.add(key);
				console.warn(
					`[svelte-realtime] ${file}: '${decl[1]}' looks like a live export but is read as text inside a string or template, so it gets no client stub. ` +
					`If it is a real export, look above it for an unbalanced quote or backtick.`
				);
			}
		}
	}
	if (hidden.length === 0) return source;
	let out = '';
	let last = 0;
	for (const at of hidden) {
		out += source.slice(last, at) + '_xport';
		last = at + 6;
	}
	return out + source.slice(last);
}

/**
 * The matches of a global pattern, each with whether it stands in code rather
 * than in a comment or in string text.
 * @param {RegExp} re
 * @param {string} source
 * @returns {Array<{ text: string, code: boolean }>}
 */
export function _findInCode(re, source) {
	const matches = [...source.matchAll(re)];
	if (matches.length === 0) return [];
	const ranges = _nonCodeRanges(source, matches[matches.length - 1].index);
	return matches.map(({ 0: text, index }) => ({ text, code: !ranges.some(([from, to]) => from <= index && index <= to) }));
}

/** @type {Map<string, string>} */
const _scanViews = new Map();
const _SCAN_VIEW_CAP = 256;

/**
 * Remember the scan view `_liveSource` built for `text`, so `_locate` reads the
 * same one.
 * @param {string} text
 * @param {string} scan
 */
export function _rememberScan(text, scan) {
	if (_scanViews.size >= _SCAN_VIEW_CAP) _scanViews.delete(/** @type {string} */ (_scanViews.keys().next().value));
	_scanViews.set(text, scan);
}

/**
 * Find `re` in the scan view of `text` (declarations in comments and strings
 * hidden), then read the match from `text` itself at that offset, so captured
 * values are the source as written. A match the source does not repeat at
 * that offset is no match: a value never comes from the scan view.
 * @param {RegExp} re
 * @param {string} text
 * @returns {RegExpExecArray | null}
 */
export function _locate(re, text) {
	let scan = _scanViews.get(text);
	if (scan === undefined) {
		scan = _hideNonCodeExports(text);
		_rememberScan(text, scan);
	}
	re.lastIndex = 0;
	const found = re.exec(scan);
	if (!found || scan === text) return found;
	const sticky = new RegExp(re.source, re.flags.replace(/[gy]/g, '') + 'y');
	sticky.lastIndex = found.index;
	return sticky.exec(text);
}
