// @ts-check
import { parse } from '@babel/parser';
import { _warnedExports } from './source-cache.js';
import { _skipNonCode, _readStringLiteral, _hideNonCodeExports, _isStubName, _isValidExportName, _rememberScan, _locate, _findInCode } from './scanner.js';
import { _parseCallbackSignature, _splitParams } from './extract-types.js';
import { _validSegmentReVite } from './patterns.js';
import { _MULTIPLAYER_NAMESPACE_MEMBERS } from '../shared/multiplayer-members.js';
import { validateFunctionTimeout } from '../shared/function-timeout.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';

/** @type {Map<string, ReturnType<typeof _inspectExports>>} */
const _exportInspections = new Map();

/**
 * Read a declaration's client budget without evaluating server code.
 * @param {string} source
 * @param {string} name
 * @returns {number | undefined}
 */
export function _extractFunctionTimeout(source, name) {
	/** @param {string} text @param {number} depth @returns {number | undefined} */
	function read(text, depth) {
		if (depth > 20) return undefined;
		const value = _resolveValue(source, text, depth);
		if (value === null) return undefined;
		const expression = _unwrap(value);
		const call = _callOpen(expression);
		if (!call) return undefined;
		const args = [];
		let at = call.open;
		while (at < expression.length && expression[at] !== ')') {
			const end = _expressionEnd(expression, at);
			args.push(expression.slice(at, end).trim());
			if (expression[end] !== ',') break;
			at = end + 1;
		}
		const optionIndex = call.callee === 'live.stream' ? 2 : 1;
		if (['live', 'live.stream', 'live.upload', 'live.binary'].includes(call.callee)) {
			const options = args[optionIndex];
			if (!options || options === 'undefined') return undefined;
			const object = _exactObject(source, options, 0, false);
			if (!object) return undefined;
			const config = _readConfig(source, object.body, 0);
			if (!config.values.has('timeout')) return undefined;
			const raw = config.values.get('timeout');
			if (raw === 'undefined' && config.stable.has('timeout')) return undefined;
			if (!config.stable.has('timeout') || raw == null || !/^\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?$/i.test(raw)) {
				throw new Error(`Cannot read client timeout for '${name}'; use a positive numeric literal or module-local constant`);
			}
			return validateFunctionTimeout(Number(raw.replaceAll('_', '')));
		}
		if (/^live\.(?:public|validated|lock|idempotent|rateLimit|volatile|breaker|scoped|gate|deprecate)$/.test(call.callee)) {
			for (const arg of args) {
				const timeout = read(arg, depth + 1);
				if (timeout !== undefined) return timeout;
			}
		}
		if (call.callee === 'pipe' && args.length > 0) {
			return read(args[0], depth + 1);
		}
		return undefined;
	}
	const declaration = _moduleBinding(source, name);
	return declaration === null ? undefined : read(declaration, 0);
}

/**
 * Walk a string and extract the content of the last balanced `{ ... }` block
 * before a closing `)`. Returns the content between the braces, or null if
 * no balanced block is found.
 *
 * This handles nested braces inside init functions so we don't misparse
 * `live.stream(topic, async () => { wrap('x', { local: true }) }, { merge: 'set' })`
 * as `merge: undefined` due to the inner `{ local: true }` ending the match early.
 *
 * @param {string} s - Source text after the first argument of live.stream(
 * @returns {string | null}
 */
export function _extractLastOptions(s) {
	let braceDepth = 0;
	let parenDepth = 0;
	let lastOpenIdx = -1;
	let lastContent = null;

	for (let i = 0; i < s.length; i++) {
		const skip = _skipNonCode(s, i);
		if (skip >= 0) { i = skip; continue; }

		const ch = s[i];
		if (ch === '(') { parenDepth++; continue; }
		if (ch === ')') {
			if (parenDepth > 0) { parenDepth--; continue; }
			// Top-level ) - this closes the live.stream() call
			return lastContent;
		}
		if (ch === '{') {
			if (braceDepth === 0 && parenDepth === 0) lastOpenIdx = i;
			braceDepth++;
		} else if (ch === '}') {
			braceDepth--;
			if (braceDepth === 0 && parenDepth === 0 && lastOpenIdx >= 0) {
				lastContent = s.slice(lastOpenIdx + 1, i);
			}
		}
	}
	return lastContent;
}

/**
 * Advance from `i` past whitespace and comments.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function _skipBlank(s, i) {
	while (i < s.length) {
		const ch = s[i];
		if (/\s/.test(ch)) { i++; continue; }
		if (ch === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) { i = _skipNonCode(s, i) + 1; continue; }
		break;
	}
	return i;
}

/**
 * Find where the expression starting at `i` ends: the next comma outside any
 * bracket, string or comment, the bracket that closes the enclosing one, or
 * the end of `s`.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function _expressionEnd(s, i) {
	let depth = 0;
	for (; i < s.length; i++) {
		const skip = _skipNonCode(s, i);
		if (skip >= 0) { i = skip; continue; }
		const ch = s[i];
		if (ch === '{' || ch === '(' || ch === '[') depth++;
		else if (ch === '}' || ch === ')' || ch === ']') { if (depth === 0) return i; depth--; }
		else if (ch === ',' && depth === 0) return i;
		else if (ch === '<') {
			const g = _typeSyntaxEnd(s, i);
			if (g > 0) i = g;
		}
	}
	return s.length;
}

/**
 * If the `<` at `i` opens TypeScript type arguments, type parameters or an
 * assertion (`Promise<Map<string, Item>>`, `fn<A, B>(`, `<K, V>(k: K) =>`,
 * `<Record<string, Fn>>{`), the index of its matching `>`; otherwise -1, as for
 * a comparison such as `i<10`. Outside their own brackets, which stay balanced,
 * type arguments hold no `:` other than a conditional type's `? :` (and so no
 * `??` or `?.`, which would pass for its `?`), so an object member's `name:`
 * or `'name':` ends the scan. Type arguments after a name are also followed by
 * what can follow a type - `(`, `=>`, a closing bracket, `,`, `;`, `|`, `&`,
 * `?`, `:`, `[`, `{` or the end - which a comparison's right side is not; an
 * `assertion` (a `<` where an expression starts) can be followed by anything.
 * @param {string} s
 * @param {number} i
 * @param {boolean} [assertion]
 * @returns {number}
 */
function _typeArgsEnd(s, i, assertion = false) {
	let angles = 0;
	let nest = 0;
	let conditionals = 0;
	for (let j = i; j < s.length; j++) {
		const skip = _skipNonCode(s, j);
		if (skip >= 0) { j = skip; continue; }
		const c = s[j];
		if (c === '=' && s[j + 1] === '>') { j++; continue; }
		if (c === '(' || c === '[' || c === '{') nest++;
		else if (c === ')' || c === ']' || c === '}') { if (nest === 0) return -1; nest--; }
		else if (nest > 0) continue;
		else if (c === '?') { if (s[j + 1] === '?' || s[j + 1] === '.') return -1; conditionals++; }
		else if (c === ':') { if (conditionals === 0) return -1; conditionals--; }
		else if (c === '<') angles++;
		else if (c === '>' && --angles === 0) {
			if (assertion) return j;
			const k = _skipBlank(s, j + 1);
			if (k >= s.length) return j;
			if (s[k] === '=') return s[k + 1] === '>' ? j : -1;
			return /[(),;\]|&?:[{}]/.test(s[k]) ? j : -1;
		}
	}
	return -1;
}

/** Words after which an expression starts, so a `<` there cannot be a comparison. */
const _EXPRESSION_AFTER_WORDS = new Set(['return', 'await', 'async', 'yield', 'function']);

/**
 * What can the `<` at `i` open? Directly after a name, type arguments
 * (`Map<string, Item>`) or a comparison (`i<10`), which `_typeArgsEnd` tells
 * apart: 'args'. Where an expression starts - after `(`, `[`, `{`, `,`, `:`,
 * `=`, `?`, a prefix `!`, `&`, `|`, `=>`, a keyword such as `async` or
 * `function`, or at the start - only an assertion or type parameters:
 * 'assertion'. After a spaced name (`a < b`) or a postfix `!` it compares: null.
 * @param {string} s
 * @param {number} i
 * @returns {'args' | 'assertion' | null}
 */
function _angleOpens(s, i) {
	if (i > 0 && /[\w$]/.test(s[i - 1])) return 'args';
	let k = i - 1;
	while (k >= 0 && /\s/.test(s[k])) k--;
	if (k < 0) return 'assertion';
	const p = s[k];
	if (p === '>') return s[k - 1] === '=' ? 'assertion' : null;
	if (p === '!') return k > 0 && /[\w$)\]]/.test(s[k - 1]) ? null : 'assertion';
	if ('([{,:=?&|'.includes(p)) return 'assertion';
	if (!/[\w$]/.test(p)) return null;
	let start = k;
	while (start > 0 && /[\w$]/.test(s[start - 1])) start--;
	return _EXPRESSION_AFTER_WORDS.has(s.slice(start, k + 1)) ? 'assertion' : null;
}

/**
 * The index of the `>` that ends the type syntax the `<` at `i` opens, or -1
 * when it opens none.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function _typeSyntaxEnd(s, i) {
	const opens = _angleOpens(s, i);
	return opens === null ? -1 : _typeArgsEnd(s, i, opens === 'assertion');
}

/**
 * Read a property key at `i`: a quoted string (its raw content), an identifier
 * or a number. `word` is true for an identifier, the only key that can be
 * written as shorthand.
 * @param {string} s
 * @param {number} i
 * @returns {{ name: string, word: boolean, end: number } | null}
 */
function _readKey(s, i) {
	const ch = s[i];
	if (ch === '\'' || ch === '"') {
		for (let j = i + 1; j < s.length; j++) {
			if (s[j] === '\\') { j++; continue; }
			if (s[j] === ch) return { name: s.slice(i + 1, j), word: false, end: j + 1 };
		}
		return null;
	}
	if (ch === undefined || !/[\w$]/.test(ch)) return null;
	let j = i + 1;
	while (j < s.length && /[\w$]/.test(s[j])) j++;
	return { name: s.slice(i, j), word: !/^\d/.test(ch), end: j };
}

/**
 * @typedef {{ kind: 'prop', name: string, value: string | null, method: boolean, shorthand?: boolean }
 *   | { kind: 'spread', expr: string }
 *   | { kind: 'unknown' }} ObjectMember
 */

/**
 * Read one member of an object literal from its source text. `value` is the
 * source text after the colon; a shorthand `name` is `name: name`, so its value
 * is the identifier; a method's value is the method itself (`method: true`).
 * A computed key, or text that is not a member, is `unknown`: it may name any
 * key.
 * @param {string} text
 * @returns {ObjectMember}
 */
function _readMember(text) {
	let i = _skipBlank(text, 0);
	if (text.startsWith('...', i)) return { kind: 'spread', expr: text.slice(i + 3) };
	if (text[i] === '*') i = _skipBlank(text, i + 1);
	let key = _readKey(text, i);
	// `async name()`, `get name()`, `set name(v)` and `async *name()`: the word
	// is a modifier when another key follows it instead of `:`, `(` or the end.
	let accessor = false;
	if (key && key.word && (key.name === 'async' || key.name === 'get' || key.name === 'set')) {
		let j = _skipBlank(text, key.end);
		if (text[j] === '*') j = _skipBlank(text, j + 1);
		const next = _readKey(text, j);
		if (next) {
			if (key.name === 'get' || key.name === 'set') accessor = true;
			key = next;
		} else if (text[j] === '[') return { kind: 'unknown' };
	}
	if (!key) return { kind: 'unknown' };
	const j = _skipBlank(text, key.end);
	if (j >= text.length) return key.word ? { kind: 'prop', name: key.name, value: key.name, method: false, shorthand: true } : { kind: 'unknown' };
	if (text[j] === ':') return { kind: 'prop', name: key.name, value: text.slice(j + 1), method: false };
	if (text[j] === '(') return { kind: 'prop', name: key.name, value: accessor ? null : text.slice(j), method: true };
	// A generic method `name<T>(...)`; anything else after a `<` is not a member.
	if (text[j] === '<') {
		const g = _typeArgsEnd(text, j);
		const paren = g > 0 ? _skipBlank(text, g + 1) : -1;
		if (paren > 0 && text[paren] === '(') return { kind: 'prop', name: key.name, value: accessor ? null : text.slice(paren), method: true };
	}
	return { kind: 'unknown' };
}

/**
 * Read the top-level members of an object literal body (the text between its
 * braces) in source order. Nested objects, calls and arrow bodies stay inside
 * the member whose value they are, so they never contribute keys.
 * @param {string} body
 * @returns {ObjectMember[]}
 */
function _readMembers(body) {
	/** @type {ObjectMember[]} */
	const members = [];
	let i = 0;
	while (i < body.length) {
		const end = _expressionEnd(body, i);
		const text = body.slice(i, end);
		if (_skipBlank(text, 0) < text.length) members.push(_readMember(text));
		i = end + 1;
	}
	return members;
}

/**
 * Keep the names that are valid RPC path segments; warn (outside production)
 * about each one that is not, since it gets no client stub.
 * @param {string[]} names
 * @param {string} what - 'Action' or 'Window', for the warning
 * @returns {string[]}
 */
function _pathSafeNames(names, what) {
	return names.filter((n) => {
		if (/^[a-zA-Z0-9_]+$/.test(n)) return true;
		if (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production') {
			console.warn(`[svelte-realtime] ${what} name '${n}' contains characters not allowed in RPC paths (only a-z, A-Z, 0-9, _ are valid) - skipped\n  See: https://svti.me/rooms`);
		}
		return false;
	});
}

/**
 * Extract the string value of a top-level property from an object body.
 * Returns null if the key is not a top-level property or its value is not a string literal.
 * @param {string} body
 * @param {string} keyName
 * @returns {string | null}
 */
export function _extractTopLevelStringProp(body, keyName) {
	let depth = 0;
	const ID_CHAR = /[\w$]/;

	for (let i = 0; i < body.length; i++) {
		const ch = body[i];

		// At depth 0, check for quoted key before _skipNonCode consumes the string
		if (depth === 0 && (ch === '\'' || ch === '"' || ch === '`')) {
			const rest = body.slice(i);
			const qm = rest.match(new RegExp(`^(['"\`])${keyName}\\1\\s*:`));
			if (qm) {
				// Advance past the colon, skip whitespace, read string value
				const valStart = i + qm[0].length;
				const trimmed = body.slice(valStart).search(/\S/);
				if (trimmed >= 0) {
					const lit = _readStringLiteral(body, valStart + trimmed);
					if (lit) return lit.value;
				}
			}
		}

		const skip = _skipNonCode(body, i);
		if (skip >= 0) { i = skip; continue; }

		// Depth tracking
		if (ch === '{' || ch === '(' || ch === '[') { depth++; continue; }
		if (ch === '}' || ch === ')' || ch === ']') { depth--; continue; }

		if (depth !== 0) continue;

		// Bare key: keyName:
		const rest = body.slice(i);
		const bare = rest.match(new RegExp(`^${keyName}\\s*:`));
		if (bare) {
			const valStart = i + bare[0].length;
			const trimmed = body.slice(valStart).search(/\S/);
			if (trimmed >= 0) {
				const lit = _readStringLiteral(body, valStart + trimmed);
				if (lit) return lit.value;
			}
		}

		// Skip whole word to avoid partial matches
		if (ID_CHAR.test(ch)) {
			while (i + 1 < body.length && ID_CHAR.test(body[i + 1])) i++;
		}
	}
	return null;
}

/**
 * Extract the raw value token of a top-level property from an object body.
 * Returns the trimmed text between the colon and the next comma/closing-brace at depth 0,
 * or null if the key is not found at the top level.
 * Useful for boolean, numeric, and simple object values where _extractTopLevelStringProp
 * (which only reads quoted strings) is too narrow.
 * @param {string} body
 * @param {string} keyName
 * @returns {string | null}
 */
export function _extractTopLevelRawValue(body, keyName) {
	let depth = 0;
	const ID_CHAR = /[\w$]/;

	for (let i = 0; i < body.length; i++) {
		const ch = body[i];

		// At depth 0, check for quoted key before _skipNonCode consumes the string
		if (depth === 0 && (ch === '\'' || ch === '"')) {
			const rest = body.slice(i);
			const qm = rest.match(new RegExp(`^(['"])${keyName}\\1\\s*:`));
			if (qm) {
				const valStart = i + qm[0].length;
				return _readTopLevelValue(body, valStart);
			}
		}

		const skip = _skipNonCode(body, i);
		if (skip >= 0) { i = skip; continue; }

		if (ch === '{' || ch === '(' || ch === '[') { depth++; continue; }
		if (ch === '}' || ch === ')' || ch === ']') { depth--; continue; }

		if (depth !== 0) continue;

		// Bare key: keyName:
		const rest = body.slice(i);
		const bare = rest.match(new RegExp(`^${keyName}\\s*:`));
		if (bare) {
			const valStart = i + bare[0].length;
			return _readTopLevelValue(body, valStart);
		}

		if (ID_CHAR.test(ch)) {
			while (i + 1 < body.length && ID_CHAR.test(body[i + 1])) i++;
		}
	}
	return null;
}

/**
 * Read a single value expression starting at `start` in `body`, stopping at
 * the next top-level comma or closing brace/paren/bracket.
 * @param {string} body
 * @param {number} start
 * @returns {string}
 */
export function _readTopLevelValue(body, start) {
	let depth = 0;
	let end = body.length;
	for (let i = start; i < body.length; i++) {
		const skip = _skipNonCode(body, i);
		if (skip >= 0) { i = skip; continue; }

		const ch = body[i];
		if (ch === '{' || ch === '(' || ch === '[') { depth++; continue; }
		if (ch === '}' || ch === ')' || ch === ']') {
			if (depth === 0) { end = i; break; }
			depth--;
			continue;
		}
		if (ch === ',' && depth === 0) { end = i; break; }
	}
	return body.slice(start, end).trim();
}

/**
 * Extract stream options from source code.
 * @param {string} source
 * @param {string} name
 * @returns {{ timeout?: number, merge?: string, key?: string, prepend?: boolean, max?: number }}
 */
export function _extractStreamOptions(source, name) {
	/** @type {any} */
	const opts = { merge: 'crud' };

	// Try topic-string pattern first: live.stream('topic', ...)
	const topicPattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.stream\\s*\\(\\s*(['"\`])([^'"\`]+)\\1`,
		's'
	);
	const topicMatch = _locate(topicPattern, source);

	let rest;
	if (topicMatch) {
		rest = source.slice(topicMatch.index + topicMatch[0].length);
	} else {
		// Fallback for dynamic streams: live.stream((ctx) => ..., { opts })
		const openPattern = new RegExp(
			`export\\s+const\\s+${name}\\s*=\\s*live\\.stream\\s*\\(`
		);
		const openMatch = _locate(openPattern, source);
		if (!openMatch) return opts;
		rest = source.slice(openMatch.index + openMatch[0].length);
	}

	// Find the options object by walking balanced braces from the last { ... }
	// before the closing ) of live.stream(). This handles nested objects
	// inside the init function body without false-matching on them.
	const optStr = _extractLastOptions(rest);
	if (optStr) {
		_applyParsedOptions(opts, optStr, source);
	}
	if (opts.merge === 'crud' && opts.key === undefined) opts.key = 'id';

	return opts;
}

/**
 * Read the `index`-th top-level argument expression of a call from the slice
 * starting right after the opening `(`. Returns null when fewer args exist.
 * @param {string} afterOpen
 * @param {number} index
 * @returns {string | null}
 */
function _callArgAt(afterOpen, index) {
	let pos = 0;
	for (let argIdx = 0; argIdx <= index; argIdx++) {
		pos = _skipBlank(afterOpen, pos);
		if (pos >= afterOpen.length || afterOpen[pos] === ')') return null;
		const end = _expressionEnd(afterOpen, pos);
		if (argIdx === index) return afterOpen.slice(pos, end).trim();
		if (afterOpen[end] !== ',') return null;
		pos = end + 1;
	}
	return null;
}

/**
 * Resolve `scope` (`'tenant' | 'shared'`) from an options argument expression
 * (inline object literal, module-local `const opts = { ... }`, spread,
 * `Object.freeze` / `Object.assign`, or a module-local string const).
 * @param {string} source
 * @param {string} expr
 * @returns {'tenant' | 'shared'}
 */
function _extractScopeFromOptionsExpr(source, expr) {
	const trimmed = expr.trim();
	if (!trimmed || trimmed === 'undefined') return 'tenant';
	const obj = _exactObject(source, trimmed, 0, false);
	if (obj) {
		const view = _readConfig(source, obj.body, 0);
		return _stringValue(view, 'scope') === 'shared' ? 'shared' : 'tenant';
	}
	const body = _firstWrittenBody(trimmed);
	if (body) {
		const view = _readConfig(source, body, 0, { guessed: true });
		return _stringValue(view, 'scope') === 'shared' ? 'shared' : 'tenant';
	}
	return 'tenant';
}

/**
 * Extract the statically declared `scope` option (`'tenant' | 'shared'`) from a
 * `live.stream()` export for registry duplicate-topic checks without leaking
 * server-only options into client stubs.
 * @param {string} source
 * @param {string} name
 * @returns {'tenant' | 'shared'}
 */
export function _extractStreamScope(source, name) {
	const openPattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.stream\\s*\\(`
	);
	const openMatch = _locate(openPattern, source);
	if (!openMatch) return 'tenant';
	const optExpr = _callArgAt(source.slice(openMatch.index + openMatch[0].length), 2);
	if (!optExpr) return 'tenant';
	return _extractScopeFromOptionsExpr(source, optExpr);
}

/**
 * Extract the static declaration of a `live.flag(topic, initialValue)` export:
 * the required topic string literal, and the second argument's source text when
 * it is present. The topic is needed so the registry can install the flag's
 * refresh watcher eagerly (keyed by topic, before the flag module is imported).
 * The `initialArg` is the raw source of the second argument and is emitted only
 * when it is a statically safe literal (a string, number, boolean, or null) so
 * the value cell can be seeded at registry load; anything else is left for the
 * flag body to seed on first import. Returns null when the topic is not a plain
 * string literal (dynamic-topic flags are not supported by the codegen).
 * @param {string} source
 * @param {string} name
 * @returns {{ topic: string, initialArg: string | null, scope: 'tenant' | 'shared' } | null}
 */
export function _extractFlagDecl(source, name) {
	const openPattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.flag\\s*\\(`
	);
	const openMatch = _locate(openPattern, source);
	if (!openMatch) return null;
	let i = openMatch.index + openMatch[0].length;
	while (i < source.length && /\s/.test(source[i])) i++;
	if (source[i] !== '\'' && source[i] !== '"' && source[i] !== '`') return null;
	const topicLit = _readStringLiteral(source, i);
	if (!topicLit) return null;
	const topic = topicLit.value;
	i = topicLit.end + 1;
	while (i < source.length && /\s/.test(source[i])) i++;
	if (source[i] !== ',') return { topic, initialArg: null, scope: 'tenant' };
	i++;
	while (i < source.length && /\s/.test(source[i])) i++;
	// Read the second argument up to the next top-level `,` or the closing `)`.
	let depth = 0;
	const argStart = i;
	while (i < source.length) {
		const skipped = _skipNonCode(source, i);
		if (skipped >= 0) { i = skipped + 1; continue; }
		const c = source[i];
		if (c === '(' || c === '[' || c === '{') depth++;
		else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
		else if (c === ',' && depth === 0) break;
		i++;
	}
	const rawArg = source.slice(argStart, i).trim();
	/** @type {string | null} */
	let initialArg = null;
	if (rawArg !== '') {
		// Only forward statically safe literals so the generated registry never
		// evaluates user expressions. String literals are re-quoted via the parsed
		// value; primitives pass through verbatim.
		if (rawArg[0] === '\'' || rawArg[0] === '"' || rawArg[0] === '`') {
			const lit = _readStringLiteral(rawArg, 0);
			if (lit && lit.end === rawArg.length - 1) initialArg = JSON.stringify(lit.value);
		} else if (rawArg === 'true' || rawArg === 'false' || rawArg === 'null' || /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(rawArg)) {
			initialArg = rawArg;
		}
	}
	/** @type {'tenant' | 'shared'} */
	let scope = 'tenant';
	if (source[i] === ',') {
		const optStart = _skipBlank(source, i + 1);
		const optEnd = _expressionEnd(source, optStart);
		scope = _extractScopeFromOptionsExpr(source, source.slice(optStart, optEnd));
	}
	return { topic, initialArg, scope };
}

/**
 * Parse option properties from an object body string into an opts object.
 * Shared by stream, channel, and room option extraction.
 * Uses _extractTopLevelStringProp for robust quoted-key and non-word value support.
 * @param {Record<string, any>} opts
 * @param {string} optStr
 * @param {string} [source] - the whole module, so a `pendingDelay` held in a
 *   module-level const or spread from one resolves
 */
export function _applyParsedOptions(opts, optStr, source = '') {
	const mergeVal = _extractTopLevelStringProp(optStr, 'merge');
	if (mergeVal) opts.merge = mergeVal;

	const keyVal = _extractTopLevelStringProp(optStr, 'key');
	if (keyVal) opts.key = keyVal;

	const rowVersionVal = _extractTopLevelStringProp(optStr, 'rowVersion');
	if (rowVersionVal) opts.rowVersion = rowVersionVal;

	const prependVal = _extractTopLevelRawValue(optStr, 'prepend');
	if (prependVal === 'true') opts.prepend = true;
	else if (prependVal === 'false') opts.prepend = false;

	const maxVal = _extractTopLevelRawValue(optStr, 'max');
	if (maxVal && /^\d+$/.test(maxVal)) opts.max = parseInt(maxVal, 10);

	const pendingConfig = _readConfig(source, optStr, 0);
	if (pendingConfig.values.has('pendingDelay')) {
		const pendingDelayVal = pendingConfig.values.get('pendingDelay');
		if (!pendingConfig.stable.has('pendingDelay') || typeof pendingDelayVal !== 'string' || !/^\d+$/.test(pendingDelayVal) || Number(pendingDelayVal) > 2147483647) {
			throw new RangeError('[svelte-realtime] pendingDelay must be an integer from 0 to 2147483647, written in the options or in a module-level const');
		}
		opts.pendingDelay = Number(pendingDelayVal);
	}

	const replayVal = _extractTopLevelRawValue(optStr, 'replay');
	if (replayVal && replayVal !== 'false') opts.replay = true;

	const versionVal = _extractTopLevelRawValue(optStr, 'version');
	if (versionVal && /^\d+$/.test(versionVal)) opts.version = parseInt(versionVal, 10);
}

/**
 * Extract channel options from source code.
 * @param {string} source
 * @param {string} name
 * @returns {{ merge?: string, key?: string, max?: number }}
 */
export function _extractChannelOptions(source, name) {
	/** @type {any} */
	const opts = { merge: 'set' };

	// Look for the options object in live.channel(topic, { ... })
	const pattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.channel\\s*\\(`
	);
	const match = _locate(pattern, source);
	if (!match) return opts;

	const startIdx = match.index + match[0].length;
	const rest = source.slice(startIdx);

	const optStr = _extractLastOptions(rest);
	if (optStr) {
		_applyParsedOptions(opts, optStr, source);
	}
	if (opts.merge === 'crud' && opts.key === undefined) opts.key = 'id';

	return opts;
}

// - Config objects ------------------------------------------------------------
//
// A room or multiplayer config decides which client members the stub carries,
// so the build reads it the way JavaScript evaluates it: members in source
// order with a later key replacing an earlier one, a shorthand `name` as
// `name: name`, an identifier read through the module-level declaration it
// names, and a spread of such an object contributing its members. A value the
// build cannot see (an import, a call, a parameter) is unknown; a spread it
// cannot follow, or a computed key, may declare any key and leaves the config
// open.

/** Words that look like identifiers but are values, not bindings. */
const _NOT_BINDINGS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'this']);

/** The source text JavaScript treats as false when it is a whole value. */
const _FALSY_VALUES = new Set(['false', 'null', 'undefined', 'void 0', '0', '-0', '0n', 'NaN', '\'\'', '""', '``']);

/** How many identifiers or spreads the build follows before calling a value unknown. */
const _MAX_RESOLVE_DEPTH = 8;

/** A TypeScript `as` / `satisfies` clause, which ends the value it follows. */
const _TYPE_CLAUSE_RE = /\s+(?:as|satisfies)\s/y;

/** The same clause written straight after a closing bracket (`}as Cfg`). */
const _TYPE_CLAUSE_AFTER_RE = /(?:as|satisfies)\s/y;

/**
 * Reduce a value's source text to the expression itself: comments dropped and
 * a trailing TypeScript `as` / `satisfies` clause cut off.
 * @param {string} text
 * @returns {string}
 */
function _bareValue(text) {
	let out = '';
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const skip = _skipNonCode(text, i);
		if (skip >= 0) {
			const comment = text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*');
			out += comment ? ' ' : text.slice(i, skip + 1);
			i = skip;
			continue;
		}
		const ch = text[i];
		if (ch === '{' || ch === '(' || ch === '[') depth++;
		else if (ch === '}' || ch === ')' || ch === ']') {
			if (--depth === 0) {
				_TYPE_CLAUSE_AFTER_RE.lastIndex = i + 1;
				if (_TYPE_CLAUSE_AFTER_RE.test(text)) { out += ch; break; }
			}
		}
		else if (depth === 0 && /\s/.test(ch) && out.trim() !== '') {
			_TYPE_CLAUSE_RE.lastIndex = i;
			if (_TYPE_CLAUSE_RE.test(text)) break;
		}
		out += ch;
	}
	return out.trim();
}

/**
 * From just after a `const` declarator's name, find the `=` that starts its
 * initializer, past a TypeScript type annotation. Returns -1 when there is none.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function _declaratorEquals(s, i) {
	i = _skipBlank(s, i);
	if (s[i] === '=') return s[i + 1] === '=' || s[i + 1] === '>' ? -1 : i;
	if (s[i] !== ':') return -1;
	let depth = 0;
	for (i++; i < s.length; i++) {
		const skip = _skipNonCode(s, i);
		if (skip >= 0) { i = skip; continue; }
		const ch = s[i];
		if (ch === '=' && s[i + 1] === '>') { i++; continue; }
		if (ch === '{' || ch === '(' || ch === '[' || ch === '<') depth++;
		else if (ch === '}' || ch === ')' || ch === ']' || ch === '>') depth--;
		else if (depth === 0 && ch === '=') return i;
		else if (depth === 0 && ch === ';') return -1;
	}
	return -1;
}

/**
 * Find where a declaration's initializer starting at `start` ends: at a `;` or
 * `,` outside brackets (a `,` starts the next declarator), or at a line break
 * after which no operator continues the expression.
 * @param {string} s
 * @param {number} start
 * @returns {{ from: number, end: number }}
 */
function _initializerSpan(s, start) {
	const from = _skipBlank(s, start);
	let depth = 0;
	let i = from;
	/** @param {number} nl */
	const endsAt = (nl) => {
		const k = _skipBlank(s, nl + 1);
		return k >= s.length || /[A-Za-z_$@}]/.test(s[k]);
	};
	for (; i < s.length; i++) {
		const skip = _skipNonCode(s, i);
		if (skip >= 0) {
			// A line comment ends on the line break, which may end the statement.
			if (depth === 0 && s[skip] === '\n' && endsAt(skip)) { i = skip; break; }
			i = skip;
			continue;
		}
		const ch = s[i];
		if (ch === '{' || ch === '(' || ch === '[') depth++;
		else if (ch === '}' || ch === ')' || ch === ']') { if (depth === 0) break; depth--; }
		else if (depth === 0 && (ch === ';' || ch === ',')) break;
		else if (depth === 0 && ch === '\n' && endsAt(i)) break;
		else if (ch === '<') {
			const g = _typeSyntaxEnd(s, i);
			if (g > 0) i = g;
		}
	}
	return { from, end: i };
}

/** The module read last; every export of a module is read against the same source. */
let _bindingsSource = '';
/** Where each module-level const's initializer starts. @type {Map<string, number>} */
let _bindings = new Map();
/** The names the module mutates through a property, `delete` or `Object.assign`. @type {Set<string>} */
let _mutated = new Set();

/**
 * The initializer, as source text, of the module-level `const` declaration of
 * `name`; null when the build cannot know its value where the config reads it:
 * an import, a function, a destructuring, a `let` / `var` (which the module may
 * assign again), or an object the module changes after creating it. A
 * declaration inside a function or block is a different binding and is skipped.
 * @param {string} source
 * @param {string} name
 * @returns {string | null}
 */
function _moduleBinding(source, name) {
	if (source !== _bindingsSource) {
		_bindings = _indexBindings(source);
		_mutated = _mutatedNames(source);
		_bindingsSource = source;
	}
	const at = _bindings.get(name);
	if (at === undefined) return null;
	const span = _initializerSpan(source, at);
	const init = source.slice(span.from, span.end);
	// A write through `name.x` changes an object; a primitive const stays what it
	// is, whatever another scope's `name` gets written.
	if (_mutated.has(name) && !_PRIMITIVE_RE.test(_bareValue(init))) return null;
	return init;
}

/** A primitive literal, which no property write can change. */
const _PRIMITIVE_RE = /^(?:true|false|null|undefined|-?(?:\d[\w.]*|\.\d[\w]*)|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`$]*`)$/;

/**
 * The source with every string, template, regex and comment blanked to spaces
 * (line breaks kept), so a pattern run over it only sees code.
 * @param {string} source
 * @returns {string}
 */
function _codeOnly(source) {
	let out = '';
	let from = 0;
	for (let i = 0; i < source.length; i++) {
		const skip = _skipNonCode(source, i);
		if (skip < 0) continue;
		out += source.slice(from, i) + source.slice(i, skip + 1).replace(/[^\n]/g, ' ');
		from = skip + 1;
		i = skip;
	}
	return out + source.slice(from);
}

/** A name written through: `name.key = v`, `name[k] += v`, `name.n++`, `++name.n`, `delete name.key`, `Object.assign(name, ...)`. */
const _MUTATION_RE = new RegExp([
	String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\.\s*[\w$]+|\[[^\]\n]*\])+\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])`,
	String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\.\s*[\w$]+|\[[^\]\n]*\])+\s*(?:\+\+|--)`,
	String.raw`(?:\+\+|--)\s*([A-Za-z_$][\w$]*)\s*[.[]`,
	String.raw`\bdelete\s+([A-Za-z_$][\w$]*)\s*[.[]`,
	String.raw`\b(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\s*\.\s*(?:set|defineProperty|deleteProperty))\s*\(\s*([A-Za-z_$][\w$]*)(?![\w$])`
].join('|'), 'g');

/**
 * The names whose object the module changes after creating it.
 * @param {string} source
 * @returns {Set<string>}
 */
function _mutatedNames(source) {
	/** @type {Set<string>} */
	const names = new Set();
	const code = _codeOnly(source);
	_MUTATION_RE.lastIndex = 0;
	let m;
	while ((m = _MUTATION_RE.exec(code)) !== null) {
		const name = m[1] || m[2] || m[3] || m[4] || m[5];
		if (name) names.add(name);
	}
	return names;
}

/**
 * Map each module-level `const` declarator to where its initializer starts.
 * @param {string} source
 * @returns {Map<string, number>}
 */
function _indexBindings(source) {
	/** @type {Map<string, number>} */
	const found = new Map();
	let depth = 0;
	for (let i = 0; i < source.length; i++) {
		const skip = _skipNonCode(source, i);
		if (skip >= 0) { i = skip; continue; }
		const ch = source[i];
		if (ch === '{' || ch === '(' || ch === '[') { depth++; continue; }
		if (ch === '}' || ch === ')' || ch === ']') { depth--; continue; }
		if (!/[A-Za-z_$]/.test(ch)) continue;
		let j = i + 1;
		while (j < source.length && /[\w$]/.test(source[j])) j++;
		if (depth === 0 && (i === 0 || !/[\w$.]/.test(source[i - 1]))) {
			if (source.slice(i, j) === 'const') {
				// `const a = 1, b = 2`: each declarator, until one the build cannot read.
				let k = j;
				for (;;) {
					const id = _readKey(source, _skipBlank(source, k));
					if (!id || !id.word) break;
					const eq = _declaratorEquals(source, id.end);
					if (eq < 0) break;
					if (!found.has(id.name)) found.set(id.name, eq + 1);
					const { end } = _initializerSpan(source, eq + 1);
					if (source[end] !== ',') break;
					k = end + 1;
				}
			}
		}
		i = j - 1;
	}
	return found;
}

/**
 * A value's expression, read through module-level declarations while it is a
 * bare identifier. Null when an identifier leads somewhere the build cannot read.
 * @param {string} source
 * @param {string} text
 * @param {number} depth
 * @returns {string | null}
 */
function _resolveValue(source, text, depth) {
	let v = _bareValue(text);
	for (let d = depth; /^[A-Za-z_$][\w$]*$/.test(v) && !_NOT_BINDINGS.has(v); d++) {
		if (d >= _MAX_RESOLVE_DEPTH) return null;
		const decl = _moduleBinding(source, v);
		if (decl === null) return null;
		v = _bareValue(decl);
	}
	return v;
}

/**
 * Strip what wraps an expression without changing the object it gives:
 * parentheses around the whole of it, a leading TypeScript `<Type>`
 * assertion and a leading `await`.
 * @param {string} v
 * @returns {string}
 */
function _unwrap(v) {
	for (;;) {
		if (/^await\s/.test(v)) { v = v.slice(5).trim(); continue; }
		if (v[0] === '(') {
			const end = _expressionEnd(v, 1);
			if (v[end] === ')' && end === v.length - 1) { v = v.slice(1, -1).trim(); continue; }
		} else if (v[0] === '<') {
			const g = _typeArgsEnd(v, 0, true);
			const rest = g > 0 ? v.slice(g + 1).trim() : '';
			if (rest !== '') { v = rest; continue; }
		}
		return v;
	}
}

/** The callee of a call: a name or a dotted path. */
const _CALLEE_RE = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/;

/**
 * If `v` starts with a call - a name or dotted path, optional type arguments,
 * then `(` - its callee and the index just after the `(`.
 * @param {string} v
 * @returns {{ callee: string, open: number } | null}
 */
function _callOpen(v) {
	const m = _CALLEE_RE.exec(v);
	if (!m) return null;
	let k = _skipBlank(v, m[0].length);
	if (v[k] === '<') {
		const g = _typeArgsEnd(v, k);
		if (g < 0) return null;
		k = _skipBlank(v, g + 1);
	}
	return v[k] === '(' ? { callee: m[0].replace(/\s/g, ''), open: k + 1 } : null;
}

/**
 * @typedef {{ body: string, open: boolean, guessed?: boolean, options?: boolean, bound?: boolean }} ObjectRead
 * `open` is set when the object may hold keys the build cannot see; `guessed`
 * when it is only the first object written in an expression (`_objectOf`);
 * `options` when it may not be the config at all but a wrapper's options - a
 * wrapper's argument or a guess; `bound` when it was read through a
 * module-level binding, which a function the module calls may have changed.
 */

/**
 * The object an expression evaluates to, read exactly: an object literal,
 * through parentheses, a TypeScript assertion, `await` and module-level
 * consts; `Object.freeze(obj)`; and `Object.assign(...)`, its arguments merged
 * in order. With `wrappers`, a call written out as `withDefaults(...)` and
 * given a single object (written in the call, a const, or another such call
 * written out) is read as that object and left open, since the wrapper may add
 * or drop keys. A call held in a const is not read as a wrapper: it may as well
 * build a schema or a client as a config. Null for anything else.
 * @param {string} source
 * @param {string} text
 * @param {number} depth
 * @param {boolean} wrappers
 * @returns {ObjectRead | null}
 */
function _exactObject(source, text, depth, wrappers) {
	const resolved = _resolveValue(source, text, depth);
	if (resolved === null || depth >= _MAX_RESOLVE_DEPTH) return null;
	const bound = resolved !== _bareValue(text);
	const read = _exactObjectOf(source, resolved, depth, wrappers && !bound);
	return read !== null && bound ? { ...read, bound } : read;
}

/**
 * `_exactObject` for an expression already read through its bindings.
 * @param {string} source
 * @param {string} resolved
 * @param {number} depth
 * @param {boolean} wrappers
 * @returns {ObjectRead | null}
 */
function _exactObjectOf(source, resolved, depth, wrappers) {
	const v = _unwrap(resolved);
	// `(config)`, `(base as Base)`: what was wrapped may itself need reading.
	if (v !== resolved) return _exactObject(source, v, depth + 1, wrappers);
	if (v[0] === '{') {
		const inner = _extractBraceContent(v);
		return inner !== null && inner.length === v.length - 2 ? { body: inner, open: false } : null;
	}
	const call = _callOpen(v);
	if (!call) return null;
	/** @type {string[]} */
	const args = [];
	let close = call.open;
	for (let i = close; ; i = close + 1) {
		close = _expressionEnd(v, i);
		if (_skipBlank(v, i) < close) args.push(v.slice(i, close));
		if (v[close] !== ',') break;
	}
	if (v[close] !== ')' || close !== v.length - 1) return null;
	if (call.callee === 'Object.assign') {
		/** @type {string[]} */
		const bodies = [];
		let open = false;
		let bound = false;
		let read = 0;
		for (const arg of args) {
			const o = _exactObject(source, arg, depth + 1, false);
			// An argument the build cannot read keeps its place as a member that
			// reads as unknown, so what it may override is known.
			if (o === null) { open = true; bodies.push('[0]: 0'); continue; }
			read++;
			bodies.push(o.body);
			if (o.open) open = true;
			if (o.bound) bound = true;
		}
		return read === 0 ? null : { body: bodies.join(',\n'), open, bound };
	}
	if (args.length !== 1) return null;
	if (call.callee === 'Object.freeze') return _exactObject(source, args[0], depth + 1, wrappers);
	if (!wrappers) return null;
	const o = _exactObject(source, args[0], depth + 1, true);
	return o === null ? null : { ...o, open: true, options: true };
}

/**
 * The object a config, its `actions` or its `windows` is set to. What
 * `_exactObject` cannot read - a call with several arguments, a curried or
 * chained call, a conditional, a function's result - is taken as the first
 * object literal written in the expression and marked `guessed`: only its
 * `name: value` and `name()` members count, so a destructuring pattern names
 * no key.
 * @param {string} source
 * @param {string} text
 * @returns {ObjectRead | null}
 */
function _objectOf(source, text) {
	const exact = _exactObject(source, text, 0, true);
	if (exact !== null) return exact;
	// The guess reads the expression as written: what a name holds is not
	// guessed into, as a const may hold a schema or a client as well as a config.
	const body = _firstWrittenBody(text);
	return body === null ? null : { body, open: true, guessed: true, options: true };
}

/**
 * The body of the first object literal written in `text` (strings and
 * comments skipped), or null.
 * @param {string} text
 * @returns {string | null}
 */
function _firstWrittenBody(text) {
	for (let i = 0; i < text.length; i++) {
		const skip = _skipNonCode(text, i);
		if (skip >= 0) { i = skip; continue; }
		if (text[i] === '{') return _extractBraceContent(text.slice(i));
	}
	return null;
}

/**
 * Does `name` name a function at module level: a function declaration, or a
 * const holding a function?
 * @param {string} source
 * @param {string} name
 * @returns {boolean}
 */
function _namesFunction(source, name) {
	const id = name.replace(/\$/g, '\\$');
	if (new RegExp(`(?:^|[;}\\n])[ \\t]*(?:export[ \\t]+)?(?:async[ \\t]+)?function[ \\t]*\\*?[ \\t]*${id}[ \\t]*[(<]`).test(_codeOnly(source))) return true;
	const init = _moduleBinding(source, name);
	if (init === null) return false;
	const v = _bareValue(init);
	return /^(?:async\s+)?function\b/.test(v) || (/^(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/.test(v) && v.includes('=>'));
}

/**
 * @typedef {{ values: Map<string, string | null>, raw: Map<string, string | null>, methods: Map<string, string>, direct: Set<string>, stable: Set<string>, open: boolean, indirect: boolean, options: boolean, wrapped: boolean, lenient: boolean }} ConfigView
 * `values` maps each key the build can see to its value's expression (null when
 * the value is unknown), `raw` to the value as written; `direct` holds the keys
 * written in the object itself rather than spread into it; `stable` the keys no
 * part the build cannot read comes after, which could override them; `open` is
 * set when part of the object may declare keys the build cannot see;
 * `indirect` when keys came through a module-level binding or a spread, which a
 * function the module calls may have changed; `options` when the object may be
 * a wrapper's options rather than the config, and `lenient` when it is also
 * fully visible and reached through a binding (see `_configArgument`).
 */

/** The spread bodies read for the module read last, so a body spread many times is read once. */
let _spreadSource = '';
/** @type {Map<string, ConfigView>} */
const _spreadViews = new Map();

/**
 * Read an object body into a config view. A `guessed` body (see `_objectOf`)
 * gives only its `name: value` and `name()` members, with the values as
 * written; a spread or shorthand in it leaves the view open, and with
 * `functionShorthand` a shorthand naming a const function counts as a key.
 * @param {string} source - the whole module, for resolving identifiers
 * @param {string} body
 * @param {number} depth
 * @param {{ withValues?: boolean, guessed?: boolean, functionShorthand?: boolean }} [opts] - `withValues: false` reads the keys only (values stay null)
 * @returns {ConfigView}
 */
function _readConfig(source, body, depth, opts = {}) {
	const { withValues = true, guessed = false, functionShorthand = false } = opts;
	/** @type {ConfigView} */
	const view = { values: new Map(), raw: new Map(), methods: new Map(), direct: new Set(), stable: new Set(), open: false, indirect: false, options: false, wrapped: false, lenient: false };
	const opaque = () => { view.open = true; view.stable.clear(); };
	if (depth > _MAX_RESOLVE_DEPTH) { opaque(); return view; }
	for (const m of _readMembers(body)) {
		if (guessed && m.kind === 'prop' && m.shorthand) {
			// A shorthand in a guess may be a destructured parameter: it names no
			// key, and can only override its own.
			view.open = true;
			view.stable.delete(m.name);
			if (functionShorthand && _namesFunction(source, m.name)) view.values.set(m.name, null);
			continue;
		}
		if (m.kind === 'unknown' || (guessed && m.kind === 'spread')) { opaque(); continue; }
		if (m.kind === 'spread') {
			view.indirect = true;
			const inner = _exactObject(source, m.expr, depth + 1, false);
			if (inner === null) { opaque(); continue; }
			if (_spreadSource !== source) { _spreadViews.clear(); _spreadSource = source; }
			const cacheKey = withValues + '\0' + inner.body;
			let spread = _spreadViews.get(cacheKey);
			if (spread === undefined) {
				spread = _readConfig(source, inner.body, depth + 1, { withValues });
				_spreadViews.set(cacheKey, spread);
			}
			if (spread.open) opaque();
			for (const [k, v] of spread.values) {
				view.values.set(k, v);
				view.raw.set(k, spread.raw.get(k) ?? null);
				if (spread.methods.has(k)) view.methods.set(k, /** @type {string} */ (spread.methods.get(k)));
				else view.methods.delete(k);
				view.direct.delete(k);
			}
			for (const k of spread.stable) view.stable.add(k);
			continue;
		}
		// A method is a function, which no flag treats as off.
		const text = /** @type {string} */ (m.value);
		view.raw.set(m.name, m.method ? null : text);
		if (m.method && m.value) view.methods.set(m.name, m.value);
		else view.methods.delete(m.name);
		view.direct.add(m.name);
		view.stable.add(m.name);
		if (!withValues || m.method) view.values.set(m.name, null);
		else view.values.set(m.name, guessed ? _bareValue(text) : _resolveValue(source, text, depth + 1));
	}
	return view;
}

/**
 * Read the config a `live.room(` / `live.multiplayer(` call is given: its
 * first argument, read by `_objectOf`. A config the build cannot see at all is
 * an empty, open view. A wrapper's argument or a guess that declares no
 * `topic` the build can see may be the wrapper's options rather than the
 * config: `options`, so only an `actions` written in it counts, and nothing it
 * names is followed. When such an object is also fully visible and reached
 * through a binding rather than written in the call, it is `lenient`: a
 * template value in it is unknown rather than a build error.
 * @param {string} source
 * @param {string} afterOpen - the source from just after the call's `(`
 * @returns {ConfigView}
 */
function _configArgument(source, afterOpen) {
	const i = _skipBlank(afterOpen, 0);
	const config = _objectOf(source, afterOpen.slice(i, _expressionEnd(afterOpen, i)));
	if (config === null) return { values: new Map(), raw: new Map(), methods: new Map(), direct: new Set(), stable: new Set(), open: true, indirect: false, options: false, wrapped: false, lenient: false };
	const view = _readConfig(source, config.body, 0, { guessed: config.guessed });
	view.wrapped = !!config.options;
	view.options = !!config.options && !view.values.has('topic');
	view.lenient = view.options && !view.open && !!config.bound;
	if (config.open) view.open = true;
	if (config.bound) view.indirect = true;
	return view;
}

/**
 * Is a config flag switched on? A key the view does not hold is off, and so is
 * one whose value is false in JavaScript (`cursors: false` spells out the
 * default, not the feature). Any other value - `true`, an object, an array, a
 * function, or a value the build cannot see - counts as on.
 * @param {ConfigView} view
 * @param {string} name
 * @returns {boolean}
 */
function _flagOn(view, name) {
	if (!view.values.has(name)) return false;
	const v = view.values.get(name);
	return v == null || !_FALSY_VALUES.has(v);
}

/**
 * Is a config flag set to a literal JavaScript treats as true (`true`, a
 * non-empty string, a non-zero number, an array or object literal)? Unlike
 * `_flagOn`, a value the build cannot evaluate does not count.
 * @param {ConfigView} view
 * @param {string} name
 * @returns {boolean}
 */
function _flagLiterallyOn(view, name) {
	const v = view.values.get(name);
	if (v == null || _FALSY_VALUES.has(v)) return false;
	return v === 'true' || v[0] === '[' || v[0] === '{' || /^(['"`]).+\1$/s.test(v) || /^-?(?:\d|\.\d)[\w.]*$/.test(v);
}

/**
 * The string a config key is set to, when its value is a plain string literal.
 * A template literal with `${...}` cannot be read and fails the build, as it
 * does when written in the call - unless the view is `lenient`, a wrapper's
 * possible options reached through a binding (see `_configArgument`).
 * @param {ConfigView} view
 * @param {string} name
 * @returns {string | null}
 */
function _stringValue(view, name) {
	const v = view.values.get(name);
	if (!v || (v[0] !== '\'' && v[0] !== '"' && v[0] !== '`')) return null;
	if (v[0] === '`' && v.includes('${') && view.lenient) return null;
	const lit = _readStringLiteral(v, 0);
	return lit && lit.end === v.length - 1 ? lit.value : null;
}

/**
 * The keys of the object a config key is set to (`actions`, `windows`), as far
 * as the build can see them. An object it holds exactly - a literal, a const,
 * `Object.freeze` / `Object.assign` - gives all its keys. Anything else, a call
 * among them, is read from the first object written in it: its `name:` and
 * `name()` members, and a shorthand naming a function in the module
 * (`withAudit({ save })`) - a call's argument may as well be its dependencies
 * (`crudActions({ db, table })`). In what may be a wrapper's
 * options (`view.options`), only a value written in the object itself counts,
 * and only that way: nothing it names is followed.
 * @param {string} source
 * @param {ConfigView} view
 * @param {string} name
 * @returns {string[]}
 */
function _objectKeys(source, view, name) {
	const v = view.raw.get(name);
	if (!v || (view.options && !view.direct.has(name))) return [];
	const exact = view.options ? null : _exactObject(source, v, 0, false);
	if (exact !== null) return [...(_readConfig(source, exact.body, 0, { withValues: false }).values.keys())];
	const body = _firstWrittenBody(v);
	return body === null ? [] : [...(_readConfig(source, body, 0, { withValues: false, guessed: true, functionShorthand: true }).values.keys())];
}

/**
 * Detect a windowed `live.aggregate(...)` export and return the window
 * names declared in its `windows: { ... }` option, or `null` if the
 * export has no windows (single-state form). The plugin treats the
 * presence/absence of windows as the discriminator between
 * "single-stream stub" and "namespace stub" client surfaces.
 *
 * The plugin parser only ever needs to know which windows exist, not their
 * type or duration. Window-spec validation (`type`, `durationMs`, `combine`
 * requirement, etc.) lives at module load time on the server side, where
 * the actual reducers and option objects are fully evaluated.
 *
 * @param {string} source
 * @param {string} name
 * @returns {string[] | null}
 */
export function _extractAggregateWindows(source, name) {
	const startPattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.aggregate\\s*\\(`
	);
	const startMatch = _locate(startPattern, source);
	if (!startMatch) return null;
	const after = source.slice(startMatch.index + startMatch[0].length);
	const optionsBody = _extractLastOptions(after);
	if (!optionsBody) return null;
	const view = _readConfig(source, optionsBody, 0);
	const keys = _pathSafeNames(_objectKeys(source, view, 'windows'), 'Window').filter(k => /^[A-Za-z_$][\w$]*$/.test(k));
	return keys.length > 0 ? keys : null;
}

/**
 * Does a room or multiplayer config statically declare an unconditional `guard`?
 * Rejects open/guessed configs, falsy literals (including parenthesized), and
 * top-level conditional/logical expressions (`cond ? fn : undefined`, `on && fn`),
 * while accepting functions, arrow functions (including `&&` / `?` inside their
 * body), method shorthands, and imported identifiers.
 * @param {ConfigView} view
 * @returns {boolean}
 */
function _hasActiveGuard(view) {
	if (view.options || view.open || !view.stable.has('guard') || !view.values.has('guard')) return false;
	const raw = view.values.get('guard');
	if (raw == null) return true;
	const v = _unwrap(raw);
	if (_FALSY_VALUES.has(v)) return false;
	if (/^(?:async\s+)?function\b/.test(v)) return true;
	let depth = 0;
	for (let i = 0; i < v.length; i++) {
		const skip = _skipNonCode(v, i);
		if (skip >= 0) { i = skip; continue; }
		const ch = v[i];
		if (ch === '(' || ch === '{' || ch === '[') depth++;
		else if (ch === ')' || ch === '}' || ch === ']') depth--;
		else if (depth === 0) {
			if (ch === '=' && v[i + 1] === '>') return true;
			if (ch === '?') return false;
			if ((ch === '&' && v[i + 1] === '&') || (ch === '|' && v[i + 1] === '|')) return false;
		}
	}
	return true;
}

/**
 * Extract room configuration info from source code for client stub generation.
 * @param {string} source
 * @param {string} name
 * @returns {{ dataOpts: any, hasPresence: boolean, hasCursors: boolean, actions: string[], isEnumerable: boolean, hasOwner: boolean, hasGuard: boolean }}
 */
export function _extractRoomInfo(source, name) {
	/** @type {{ dataOpts: any, hasPresence: boolean, hasCursors: boolean, actions: string[], isEnumerable: boolean, hasOwner: boolean, hasGuard: boolean }} */
	const info = { dataOpts: { merge: 'crud' }, hasPresence: false, hasCursors: false, actions: [], isEnumerable: false, hasOwner: false, hasGuard: false };

	// Find the start of live.room({ ... }) call
	const startPattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.room\\s*\\(`
	);
	const startMatch = _locate(startPattern, source);
	if (!startMatch) return info;

	const view = _configArgument(source, source.slice(startMatch.index + startMatch[0].length));
	info.hasPresence = _flagOn(view, 'presence');
	info.hasCursors = _flagOn(view, 'cursors');
	// Room enumeration is opt-in via `enumerable: true` or a `meta` function.
	info.isEnumerable = _flagOn(view, 'enumerable') || _flagOn(view, 'meta');
	// Room ownership is opt-in via `owner: true`.
	info.hasOwner = _flagOn(view, 'owner');
	// A room guard gates every room sub-stream and action, but not a lobby list;
	// an open config may enable a lobby list or override guard dynamically.
	info.hasGuard = _hasActiveGuard(view);

	const mergeVal = _stringValue(view, 'merge');
	if (mergeVal) info.dataOpts.merge = mergeVal;

	const keyVal = _stringValue(view, 'key');
	if (keyVal) info.dataOpts.key = keyVal;
	if (info.dataOpts.merge === 'crud' && info.dataOpts.key === undefined) info.dataOpts.key = 'id';

	info.actions = _pathSafeNames(_objectKeys(source, view, 'actions'), 'Action');

	return info;
}

/**
 * Whether a parsed parameter has a top-level default initializer (`=`).
 * Skips `=>` inside TypeScript function types and defaults nested inside
 * destructuring or generic syntax.
 * @param {string} param
 * @returns {boolean}
 */
function _hasDefaultParam(param) {
	let depth = 0;
	for (let i = 0; i < param.length; i++) {
		const skip = _skipNonCode(param, i);
		if (skip >= 0) { i = skip; continue; }
		const ch = param[i];
		if (ch === '=' && param[i + 1] === '>') { i++; continue; }
		if (ch === '(' || ch === '{' || ch === '[' || ch === '<') depth++;
		else if (ch === ')' || ch === '}' || ch === ']' || ch === '>') { if (depth > 0) depth--; }
		else if (depth === 0 && ch === '=') return true;
	}
	return false;
}

/**
 * Unwrap parenthesized expressions and follow module-level consts up to
 * `_MAX_RESOLVE_DEPTH`.
 * @param {string} source
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
function _resolveWrapped(source, value) {
	let current = value ?? null;
	for (let depth = 0; current && depth < _MAX_RESOLVE_DEPTH; depth++) {
		const inner = _unwrap(current);
		if (inner === current) break;
		current = _resolveValue(source, inner, depth);
	}
	return current;
}

/**
 * Strip line and block comments from a parameter snippet while preserving strings.
 * @param {string} str
 * @returns {string}
 */
function _stripComments(str) {
	let out = '';
	for (let i = 0; i < str.length; i++) {
		const skip = _skipNonCode(str, i);
		if (skip >= 0) {
			const comment = str[i] === '/' && (str[i + 1] === '/' || str[i + 1] === '*');
			out += comment ? ' ' : str.slice(i, skip + 1);
			i = skip;
			continue;
		}
		out += str[i];
	}
	return out.trim();
}

/**
 * Extract the server's `_cursorArgCount` (`topicArgs` if set, otherwise
 * `Math.max(0, topic.length - 1)`) when statically known.
 * @param {string} source
 * @param {ConfigView} view
 * @returns {number | undefined}
 */
function _extractTopicArgs(source, view) {
	if (view.options || view.wrapped) return undefined;
	if (view.values.has('topicArgs')) {
		if (!view.stable.has('topicArgs')) return undefined;
		const resolved = _resolveWrapped(source, view.values.get('topicArgs'));
		if (resolved === 'undefined' || resolved === 'void 0') {
			// Explicit undefined falls back to topic.length on the server.
		} else if (resolved && /^\d+$/.test(resolved)) {
			return Number(resolved);
		} else {
			return undefined;
		}
	} else if (view.open) {
		// An earlier opaque spread may supply topicArgs unless a later
		// property overrides it.
		return undefined;
	}
	if (!view.stable.has('topic')) return undefined;
	const method = view.methods.get('topic');
	const fnText = method
		? 'function' + method
		: _resolveWrapped(source, view.values.get('topic'));
	if (!fnText) return undefined;
	const sig = _parseCallbackSignature(fnText, 0);
	if (!sig) return undefined;
	const params = _splitParams(sig.paramsStr).map(_stripComments).filter(Boolean);
	const start = params.length > 0 && /^this\s*:/.test(params[0]) ? 1 : 0;
	let count = 0;
	for (let i = start; i < params.length; i++) {
		const p = params[i];
		if (p.startsWith('...') || _hasDefaultParam(p)) break;
		count++;
	}
	return Math.max(0, count - 1);
}

/**
 * Extract multiplayer config for client-stub generation. The config is
 * room-shaped (topic / init / presence / cursors / actions / merge / key), so
 * the room extractor supplies the data options and the presence / cursor /
 * action discriminators; the field-surface keys are read separately so a
 * future client surface can be told which surfaces were declared.
 *
 * `joins` says whether room() holds the data stream, which is what makes the
 * caller a member: membership matters in a room with presence or an owner, and
 * a config the build cannot fully see may declare either.
 * @param {string} source
 * @param {string} name
 * @returns {{ dataOpts: any, hasPresence: boolean, hasCursors: boolean, canSendCursors: boolean, topicArgs: number | undefined, actions: string[], typing: boolean, hasLocks: boolean, reactions: boolean, selections: string | null, hasOwner: boolean, joins: boolean, hasGuard: boolean, isEnumerable: boolean }}
 */
export function _extractMultiplayerInfo(source, name) {
	const startPattern = new RegExp(
		`export\\s+const\\s+${name}\\s*=\\s*live\\.multiplayer\\s*\\(`
	);
	const startMatch = _locate(startPattern, source);

	const info = {
		dataOpts: { merge: 'crud', key: 'id' },
		hasPresence: false,
		hasCursors: false,
		canSendCursors: true,
		topicArgs: /** @type {number | undefined} */ (undefined),
		actions: /** @type {string[]} */ ([]),
		typing: false,
		hasLocks: false,
		reactions: false,
		selections: /** @type {string | null} */ (null),
		hasOwner: false,
		joins: false,
		hasGuard: false,
		isEnumerable: false
	};
	if (!startMatch) return info;

	const view = _configArgument(source, source.slice(startMatch.index + startMatch[0].length));
	info.hasPresence = _flagOn(view, 'presence');
	// A parenthesized flag can itself name another module-local constant.
	let cursors = view.values.get('cursors');
	for (let depth = 0; cursors && depth < _MAX_RESOLVE_DEPTH; depth++) {
		const inner = _unwrap(cursors);
		if (inner === cursors) break;
		cursors = _resolveValue(source, inner, depth);
		view.values.set('cursors', cursors);
	}
	info.hasCursors = _flagOn(view, 'cursors');
	// An opaque spread can supply cursor handlers even when the build sees
	// no stream. Keep sends unless a later explicit flag rules them out.
	info.canSendCursors = info.hasCursors || (view.open && !view.stable.has('cursors'));
	info.topicArgs = _extractTopicArgs(source, view);
	info.typing = _flagOn(view, 'typing');
	info.hasLocks = _flagOn(view, 'locks');
	info.reactions = _flagOn(view, 'reactions');
	info.selections = _stringValue(view, 'selections') || null;
	info.hasOwner = _flagOn(view, 'owner');
	info.isEnumerable = _flagOn(view, 'enumerable') || _flagOn(view, 'meta');
	info.hasGuard = _hasActiveGuard(view);

	const mergeVal = _stringValue(view, 'merge');
	if (mergeVal) info.dataOpts.merge = mergeVal;
	const keyVal = _stringValue(view, 'key');
	if (keyVal) info.dataOpts.key = keyVal;

	// The server refuses an action named like a namespace member, so a name in
	// that set can only be a misreading; emitting it would replace the member.
	info.actions = _pathSafeNames(_objectKeys(source, view, 'actions'), 'Action').filter((a) => !_MULTIPLAYER_NAMESPACE_MEMBERS.has(a));

	// A presence field (typing / locks / selections) is stamped on a roster entry,
	// which only exists when presence is set, and the server refuses a field that
	// is on without a presence function when the module loads. Catch it at build
	// time when the field is set to a literal that is on in a config written out
	// in the call. Where the presence function may come from what the build
	// cannot see - an open config, or keys read through a binding or a spread a
	// function the module calls may have changed - such a field tells the build
	// presence is there, since a config that runs has it; the server's check at
	// load stands behind it. A field whose value the build cannot evaluate is
	// left to the server.
	// A field a later part the build cannot read may override is not counted.
	const fieldOn = ['typing', 'locks', 'selections'].some((k) => view.stable.has(k) && _flagLiterallyOn(view, k));
	if (fieldOn && !info.hasPresence && (view.open || view.indirect)) info.hasPresence = true;
	info.joins = info.hasPresence || info.hasOwner || view.open;
	if (fieldOn && !info.hasPresence) {
		throw new Error(
			`[svelte-realtime] ${name}: live.multiplayer() declares a presence field (typing / locks / selections) but has no presence function. Presence fields are stamped on a roster entry that only exists when presence is set, so add a presence function. Reactions do not require presence.\n  See: https://svti.me/multiplayer`
		);
	}

	return info;
}

/**
 * Extract content between matching braces { ... } respecting nesting.
 * Input should start at or before the opening brace.
 * @param {string} str
 * @returns {string | null}
 */
export function _extractBraceContent(str) {
	const start = str.indexOf('{');
	if (start === -1) return null;
	let depth = 0;
	for (let i = start; i < str.length; i++) {
		const ch = str[i];

		const skip = _skipNonCode(str, i);
		if (skip >= 0) { i = skip; continue; }

		if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth === 0) return str.slice(start + 1, i);
		}
	}
	return null;
}

// - Stream wrappers -----------------------------------------------------------
//
// `live.public`, `live.gate`, `live.scoped`, `live.breaker`, `live.deprecate`
// and `pipe` preserve a stream: the server answers it only to a subscribe, and
// runtime metadata preserves derived, aggregate, flag and channel behavior.
// Codegen reads declarations as `export const name = live.<stream kind>(...)`,
// so a wrapped stream is read as the stream it wraps.
//
// The patterns also match `live.validated`, `live.rateLimit`, `live.idempotent`,
// `live.lock` and `live.volatile`. One of the first four around a stream throws
// STREAM_RPC_WRAPPER_ORDER, and `live.volatile` around `live.upload` throws its
// own error. Around `live.binary` (`live.public`, `live.deprecate`) and
// `live.upload` (the wrappers an upload accepts) the wrappers are read away too.

const _WRAPPER_EXPORT_RE = /export\s+const\s+(\w+)\s*=\s*(?:live\.(public|gate|scoped|breaker|deprecate|validated|rateLimit|idempotent|lock|volatile)|(pipe))\s*\(/g;
const _STREAM_KIND_RE = /live\.(stream|channel|derived|aggregate|flag)\s*\(/y;
const _TRANSPORT_KIND_RE = /live\.(binary|upload)\s*\(/y;
const _STREAM_NAMESPACE_RE = /live\.(?:room|multiplayer|doc|map|array|smooth)\s*\(/y;
const _WRAPPER_CALL_RE = /(?:live\.(public|gate|scoped|breaker|deprecate|validated|rateLimit|idempotent|lock|volatile)|(pipe))\s*\(/y;
const _RPC_WRAPPER_KINDS = new Set(['validated', 'rateLimit', 'idempotent', 'lock']);
const _UPLOAD_WRAPPER_KINDS = new Set(['live', 'public', 'deprecate', 'validated', 'rateLimit', 'scoped', 'breaker', 'lock', 'idempotent']);

/**
 * Recovery for incomplete source while editing, when parsing fails.
 * The ranges to blank so each wrapped stream declaration
 * (`live.public`, `live.gate`, `live.scoped`, `live.breaker`, `live.deprecate`,
 * `pipe`, in any nesting) reads as the underlying `live.<stream kind>(...)`, and a
 * wrapped `live.binary` or `live.upload` as the call it wraps. Throws
 * STREAM_RPC_WRAPPER_ORDER for `live.validated`, `live.rateLimit`,
 * `live.idempotent` or `live.lock` around a stream, and refuses `live.volatile`
 * around `live.upload`.
 * @param {string} scan - the source with non-code declarations hidden
 * @param {string} [file]
 * @returns {{ cuts: Array<[number, number]>, publicMarked: boolean }}
 */
function _streamWrapperCuts(scan, file) {
	/** @type {Array<[number, number]>} */
	const all = [];
	let publicMarked = false;
	if (!scan.includes('live.') && !scan.includes('pipe')) {
		return { cuts: all, publicMarked };
	}
	_WRAPPER_EXPORT_RE.lastIndex = 0;
	let m;
	next: while ((m = _WRAPPER_EXPORT_RE.exec(scan)) !== null) {
		/** @type {string[]} */
		const wrappers = [];
		/** @type {Array<[number, number]>} */
		const cuts = [];
		let pos = m.index + m[0].lastIndexOf(m[2] ? 'live.' : 'pipe');
		for (;;) {
			_WRAPPER_CALL_RE.lastIndex = pos;
			const w = _WRAPPER_CALL_RE.exec(scan);
			if (!w) break;
			const kindName = w[1] || w[2];
			const open = pos + w[0].length;
			let innerStart = _skipBlank(scan, open);
			let innerEnd;
			let close;
			if (kindName === 'pipe' || kindName === 'deprecate') {
				// Both take the stream first, followed by optional arguments.
				innerEnd = _expressionEnd(scan, innerStart);
				close = innerEnd;
				while (scan[close] === ',') {
					const nextArg = _skipBlank(scan, close + 1);
					if (scan[nextArg] === ')') { close = nextArg; break; }
					close = _expressionEnd(scan, nextArg);
				}
				if (scan[close] !== ')') continue next;
			} else {
				if (kindName !== 'public' && kindName !== 'volatile') {
					const firstEnd = _expressionEnd(scan, open);
					if (scan[firstEnd] !== ',') continue next;
					innerStart = _skipBlank(scan, firstEnd + 1);
				}
				innerEnd = _expressionEnd(scan, innerStart);
				close = innerEnd;
				if (scan[close] === ',') close = _skipBlank(scan, close + 1);
				if (scan[close] !== ')') continue next;
			}
			wrappers.push(kindName);
			cuts.push([pos, innerStart], [innerEnd, close + 1]);
			pos = innerStart;
		}
		_STREAM_KIND_RE.lastIndex = pos;
		const kind = _STREAM_KIND_RE.exec(scan);
		const rpcWrapper = wrappers.findLast((name) => _RPC_WRAPPER_KINDS.has(name));
		_STREAM_NAMESPACE_RE.lastIndex = pos;
		const matchesWholeCall = (/** @type {RegExpExecArray} */ match) => {
			let close = _expressionEnd(scan, pos + match[0].length);
			while (scan[close] === ',') close = _expressionEnd(scan, close + 1);
			return scan[close] === ')' && _skipBlank(scan, close + 1) === cuts.at(-1)?.[0];
		};
		if (rpcWrapper) {
			const declaration = kind || _STREAM_NAMESPACE_RE.exec(scan);
			if (declaration && matchesWholeCall(declaration)) {
				throw new Error(realtimeErrorMessage(
					REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER,
					' (live.' + rpcWrapper + '(), export ' + m[1] + (file ? ' in ' + file : '') + ')'
				));
			}
			_TRANSPORT_KIND_RE.lastIndex = pos;
			const transport = _TRANSPORT_KIND_RE.exec(scan);
			if (!transport || transport[1] !== 'upload' || !matchesWholeCall(transport)) continue;
			if (wrappers.includes('volatile')) {
				throw new Error('[svelte-realtime] live.volatile() cannot wrap live.upload() (export ' + m[1] + (file ? ' in ' + file : '') + ')');
			}
			if (!wrappers.every(name => _UPLOAD_WRAPPER_KINDS.has(name))) continue;
		} else if (!kind) {
			_TRANSPORT_KIND_RE.lastIndex = pos;
			const transport = _TRANSPORT_KIND_RE.exec(scan);
			if (!transport || !matchesWholeCall(transport)) continue;
			if (transport[1] === 'upload') {
				if (wrappers.includes('volatile')) {
					throw new Error('[svelte-realtime] live.volatile() cannot wrap live.upload() (export ' + m[1] + (file ? ' in ' + file : '') + ')');
				}
				if (!wrappers.every(name => _UPLOAD_WRAPPER_KINDS.has(name))) continue;
			} else if (!wrappers.every(name => name === 'public' || name === 'deprecate')) {
				continue;
			}
		} else if (wrappers.includes('volatile')) {
			continue;
		}
		if (wrappers.includes('public')) publicMarked = true;
		all.push(...cuts);
	}
	return { cuts: all.sort((x, y) => x[0] - y[0]), publicMarked };
}

/**
 * Blank `cuts` with spaces, keeping line breaks, so every offset stays put.
 * @param {string} s
 * @param {Array<[number, number]>} cuts
 * @returns {string}
 */
function _applyCuts(s, cuts) {
	if (cuts.length === 0) return s;
	let out = '';
	let last = 0;
	for (const [from, to] of cuts) {
		out += s.slice(last, from) + s.slice(from, to).replace(/[^\n]/g, ' ');
		last = to;
	}
	return out + s.slice(last);
}

const _HANDLER_FIRST = new Set(['live', 'pipe', 'public', 'volatile', 'deprecate']);
const _HANDLER_SECOND = new Set(['gate', 'scoped', 'breaker', ..._RPC_WRAPPER_KINDS]);
const _STREAM_KINDS = new Set(['stream', 'channel', 'derived', 'aggregate', 'flag']);
const _NON_CALLABLE_KINDS = new Set(['cron', 'effect', 'webhook', 'room', 'multiplayer', 'smooth', 'doc', 'map', 'array']);
const _COMPLETED_DECLARATIONS = new Set([..._STREAM_KINDS, 'room', 'multiplayer', 'doc', 'map', 'array', 'smooth']);
const _TRANSPARENT_SYNTAX = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSTypeAssertion', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSInstantiationExpression']);

/** @param {any} node */
export function _unwrapTypedExpression(node) {
	while (node && _TRANSPARENT_SYNTAX.has(node.type)) node = node.expression;
	return node;
}

/** @param {any} call @returns {string | null} */
function _inlineLiveCallName(call) {
	if (call?.type !== 'CallExpression') return null;
	const callee = _unwrapTypedExpression(call.callee);
	if (callee?.type === 'Identifier' && (callee.name === 'live' || callee.name === 'pipe')) return callee.name;
	if (callee?.type !== 'MemberExpression' || callee.computed || callee.property?.type !== 'Identifier') return null;
	const obj = _unwrapTypedExpression(callee.object);
	if (obj?.type === 'Identifier' && obj.name === 'live') return callee.property.name;
	if (obj?.type === 'MemberExpression' && !obj.computed && obj.property?.type === 'Identifier' && obj.property.name === 'webhooks'
		&& (callee.property.name === 'inbound' || callee.property.name === 'outbound')) {
		const root = _unwrapTypedExpression(obj.object);
		if (root?.type === 'Identifier' && root.name === 'live') return 'webhook';
	}
	return null;
}

/**
 * The callee of a `live` call in the form the patterns look for.
 * @param {any} call @param {string} kind
 */
function _plainCallee(call, kind) {
	if (kind === 'live' || kind === 'pipe') return kind;
	const callee = _unwrapTypedExpression(call.callee);
	return _unwrapTypedExpression(callee.object).type === 'MemberExpression' ? 'live.webhooks.' + callee.property.name : 'live.' + kind;
}

/** Whether nothing but the server runs what this call declares: a schedule, an effect or an outbound webhook. @param {any} call */
function _isJob(call) {
	const kind = _inlineLiveCallName(call);
	return kind === 'cron' || kind === 'effect' || (kind === 'webhook' && _plainCallee(call, kind).endsWith('.outbound'));
}

/**
 * The jobs that evaluating an expression declares. Functions run later, and
 * what an application's own function makes of a job is up to that function.
 * @param {any} expression @param {ReturnType<typeof _moduleNames>} names
 */
function _jobsIn(expression, { bindings, several }) {
	/** @type {Set<any>} */
	const jobs = new Set();
	const seen = new Set();
	/** @param {any} node */
	const visit = (node) => {
		if (Array.isArray(node)) { for (const child of node) visit(child); return; }
		if (typeof node?.type !== 'string' || seen.has(node) || node.type.endsWith('Function') || node.type.endsWith('FunctionExpression') || node.type === 'ObjectMethod' || node.type.startsWith('Class')) return;
		seen.add(node);
		if (node.type === 'Identifier') visit(bindings.get(node.name) ?? several.get(node.name));
		else if (node.type === 'MemberExpression') visit(node.object);
		else if (node.type === 'CallExpression') {
			if (_isJob(node)) jobs.add(node);
			else if (_inlineLiveCallName(node) !== null) visit(node.arguments);
		} else if (node.type === 'ObjectProperty') visit(node.value);
		else for (const key in node) if (key !== 'loc' && key !== 'typeAnnotation' && typeof node[key] === 'object') visit(node[key]);
	};
	visit(expression);
	return jobs;
}

/**
 * Follow only direct calls and module-local names that are given one value.
 * Property reads (including a stream's .load) and callback bodies may produce
 * ordinary RPC handlers and are intentionally left alone.
 * @param {any} expression
 * @param {Map<string, any>} bindings
 * @param {string[]} [wrappers]
 */
function _unwrapInlineHandler(expression, bindings, wrappers) {
	let call = _unwrapTypedExpression(expression);
	let remaining = bindings.size;
	for (;;) {
		// A longer chain would repeat a binding (cyclic aliases).
		if (call?.type === 'Identifier' && remaining-- > 0 && bindings.has(call.name)) {
			call = _unwrapTypedExpression(bindings.get(call.name));
			continue;
		}
		const name = _inlineLiveCallName(call);
		if (name === null) return call;
		if (_HANDLER_FIRST.has(name)) call = _unwrapTypedExpression(call.arguments[0]);
		else if (_HANDLER_SECOND.has(name)) call = _unwrapTypedExpression(call.arguments[1]);
		else return call;
		wrappers?.push(name);
	}
}

/**
 * Read known own properties of an inline object. A value after a spread
 * or computed key is still conclusive; such a member can hide earlier keys.
 * @param {any} expression
 * @returns {Map<string, any>}
 */
function _inlineObjectProperties(expression) {
	const properties = new Map();
	const object = _unwrapTypedExpression(expression);
	if (object?.type !== 'ObjectExpression') return properties;
	for (const member of object.properties) {
		const key = member.key;
		const name = key?.type === 'StringLiteral' ? key.value : !member.computed && key?.type === 'Identifier' ? key.name : null;
		if (name === null) properties.clear();
		else if (name !== '__proto__' || member.computed || member.type !== 'ObjectProperty' || member.shorthand) properties.set(name, member.value);
	}
	return properties;
}

/** @param {any} pattern @param {(name: string) => void} found */
function _patternNames(pattern, found) {
	const target = _unwrapTypedExpression(pattern);
	if (target?.type === 'Identifier') found(target.name);
	else if (target?.type === 'ArrayPattern') for (const element of target.elements) _patternNames(element, found);
	else if (target?.type === 'ObjectPattern') for (const member of target.properties) _patternNames(member.argument ?? member.value, found);
	else if (target?.type === 'AssignmentPattern') _patternNames(target.left, found);
	else if (target?.type === 'RestElement') _patternNames(target.argument, found);
}

/**
 * Every value the module gives each of its top-level `let` and `var` names.
 * A change that does not name its value, such as `name++` or a pattern, adds
 * null. A local variable with the same name counts too, so a name with one
 * value never has another.
 * @param {any[]} body
 * @returns {Map<string, any[]>}
 */
function _mutableValues(body) {
	/** @type {Map<string, any[]>} */
	const values = new Map();
	for (const statement of body) {
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind === 'const') continue;
		for (const { id, init } of declaration.declarations) {
			if (id.type !== 'Identifier') continue;
			const known = values.get(id.name) ?? [];
			if (init) known.push(init);
			values.set(id.name, known);
		}
	}
	if (values.size === 0) return values;
	/** @param {any} node */
	const visit = (node) => {
		if (Array.isArray(node)) { for (const child of node) visit(child); return; }
		if (typeof node?.type !== 'string') return;
		if (node.type === 'AssignmentExpression') {
			const plain = /^(?:\?\?|\|\|)?=$/.test(node.operator) && _unwrapTypedExpression(node.left).type === 'Identifier';
			_patternNames(node.left, name => values.get(name)?.push(plain ? node.right : null));
		} else if (node.type === 'UpdateExpression') _patternNames(node.argument, name => values.get(name)?.push(null));
		else if ((node.type === 'ForOfStatement' || node.type === 'ForInStatement') && node.left.type !== 'VariableDeclaration') {
			_patternNames(node.left, name => values.get(name)?.push(null));
		}
		for (const key in node) if (key !== 'loc' && typeof node[key] === 'object') visit(node[key]);
	};
	visit(body);
	return values;
}

/**
 * The values each top-level name of a module can hold, and what it imports.
 * @param {any[]} body
 */
function _moduleNames(body) {
	/** @type {Map<string, any>} */
	const bindings = new Map();
	/** @type {Map<string, ImportedName>} */
	const imports = new Map();
	/** Names that hold nothing until something assigns them. */
	const unset = new Set();
	/** Functions declared by name. */
	const functions = new Set();
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
			for (const spec of statement.specifiers) {
				if (spec.importKind === 'type') continue;
				const name = spec.type === 'ImportSpecifier' ? spec.imported.name ?? spec.imported.value
					: spec.type === 'ImportDefaultSpecifier' ? 'default' : '*';
				imports.set(spec.local.name, { from: statement.source.value, name });
			}
			continue;
		}
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type === 'FunctionDeclaration' && declaration.id) functions.add(declaration.id.name);
		if (declaration?.type !== 'VariableDeclaration') continue;
		for (const { id, init } of declaration.declarations) {
			if (id.type !== 'Identifier') continue;
			if (!init) unset.add(id.name);
			else if (declaration.kind === 'const') bindings.set(id.name, init);
		}
	}
	/** @type {Map<string, any[]>} */
	const several = new Map();
	for (const [name, values] of _mutableValues(body)) {
		if (values.length === 1 && values[0]) bindings.set(name, values[0]);
		else if (values.length > 1) several.set(name, values);
	}
	return { bindings, imports, several, unset, functions };
}

/** @typedef {{ from: string, name: string }} ImportedName */
/** @typedef {{ kind: string } | ImportedName} PossibleValue */

/**
 * What an expression can turn out to be when it is not one known call: the kind
 * of each `live` call it may hold, and each import it may come from.
 * @param {any} expression
 * @param {ReturnType<typeof _moduleNames>} names
 * @returns {PossibleValue[]}
 */
function _possibleValues(expression, names) {
	/** @type {PossibleValue[]} */
	const found = [];
	const seen = new Set();
	/** @param {any} node */
	const visit = (node) => {
		const value = _unwrapInlineHandler(node, names.bindings);
		if (!value || seen.has(value)) return;
		seen.add(value);
		const kind = _inlineLiveCallName(value);
		if (kind) found.push({ kind });
		else if (value.type === 'ConditionalExpression') { visit(value.consequent); visit(value.alternate); }
		else if (value.type === 'LogicalExpression') { visit(value.left); visit(value.right); }
		else if (value.type === 'Identifier') {
			const imported = names.imports.get(value.name);
			if (imported) found.push(imported);
			else for (const each of names.several.get(value.name) ?? []) visit(each);
		} else if (value.type === 'MemberExpression' && !value.computed) {
			const root = _unwrapTypedExpression(value.object);
			const imported = root?.type === 'Identifier' ? names.imports.get(root.name) : undefined;
			if (imported?.name === '*') found.push({ from: imported.from, name: value.property.name });
			else if (root?.type === 'Identifier') visit(_inlineObjectProperties(names.bindings.get(root.name)).get(value.property.name));
		}
	};
	visit(expression);
	return found;
}

/** The last module parsed. The registry reads its loading plan off the tree that the declarations were read from. */
let _lastParsed = { source: '', body: /** @type {any[] | null} */ (null) };

/** @param {string} source @returns {any[] | null} */
function _parseModule(source) {
	if (_lastParsed.source === source) return _lastParsed.body;
	let body = null;
	try {
		body = parse(source, {
			sourceType: 'module', attachComment: false, createParenthesizedExpressions: true,
			plugins: ['typescript', 'decorators-legacy']
		}).program.body;
	} catch {}
	_lastParsed = { source, body };
	return body;
}

/**
 * A live setup call in a live file has to run before its policy is needed.
 * Inspect the original source so aliases, comments between tokens and TypeScript
 * wrappers do not hide the call from the generated startup registry.
 * @param {string} source
 * @param {string} file
 * @param {string} method
 * @param {(call: any) => boolean} [accept]
 */
export function _liveCallInSource(source, file, method, accept = () => true) {
	if (!source.includes(method)) return false;
	const body = _parseModule(source);
	if (!body) {
		if (_findInCode(new RegExp(`\\b${method}\\b`, 'g'), source).some(match => match.code)) {
			const reason = method === 'middleware' ? 'login check can run before the first call' : 'stream policy can run before the first publish';
			throw new Error(`[svelte-realtime] ${file}: cannot inspect a possible live.${method}() call. The live file must parse so its ${reason}.`);
		}
		return false;
	}
	const liveNames = new Set();
	for (const statement of body) {
		if (statement.type !== 'ImportDeclaration' || statement.source.value !== 'svelte-realtime/server' || statement.importKind === 'type') continue;
		for (const spec of statement.specifiers) {
			if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type' && (spec.imported.name ?? spec.imported.value) === 'live') liveNames.add(spec.local.name);
		}
	}
	if (liveNames.size === 0) return false;

	/** @param {any} pattern @param {Set<string>} live @param {Set<string>} methods */
	const hide = (pattern, live, methods) => {
		if (!pattern) return;
		if (pattern.type === 'Identifier') { live.delete(pattern.name); methods.delete(pattern.name); }
		else if (pattern.type === 'RestElement') hide(pattern.argument, live, methods);
		else if (pattern.type === 'AssignmentPattern') hide(pattern.left, live, methods);
		else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) hide(item, live, methods);
		else if (pattern.type === 'ObjectPattern') for (const item of pattern.properties) hide(item.value ?? item.argument, live, methods);
	};
	/** @param {any} node @param {Set<string>} live @returns {boolean} */
	const methodMember = (node, live) => {
		const member = _unwrapTypedExpression(node);
		if (member?.type !== 'MemberExpression' && member?.type !== 'OptionalMemberExpression') return false;
		const property = member.computed ? member.property?.value : member.property?.name;
		const object = _unwrapTypedExpression(member.object);
		return property === method && object?.type === 'Identifier' && live.has(object.name);
	};
	/** @param {any} item @param {Set<string>} live @param {Set<string>} methods */
	const rememberAlias = (item, live, methods) => {
		const init = _unwrapTypedExpression(item.init);
		if (item.id.type === 'Identifier') {
			if (init?.type === 'Identifier' && live.has(init.name)) live.add(item.id.name);
			else if ((init?.type === 'Identifier' && methods.has(init.name)) || methodMember(init, live)) methods.add(item.id.name);
		} else if (item.id.type === 'ObjectPattern' && init?.type === 'Identifier' && live.has(init.name)) {
			for (const property of item.id.properties) {
				if (property.key?.name === method || property.key?.value === method) {
					const name = property.value?.name;
					if (name) methods.add(name);
				}
			}
		}
	};
	/** @param {any[]} statements @param {Set<string>} live @param {Set<string>} methods */
	const scopeFor = (statements, live, methods) => {
		const insideLive = new Set(live), insideMethods = new Set(methods);
		for (const statement of statements) {
			const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type === 'VariableDeclaration') {
				for (const item of declaration.declarations) hide(item.id, insideLive, insideMethods);
			} else if (declaration?.type === 'FunctionDeclaration' || declaration?.type === 'ClassDeclaration') {
				hide(declaration.id, insideLive, insideMethods);
			}
		}
		// Functions may refer to a const alias declared later in this scope.
		for (const statement of statements) {
			const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
				for (const item of declaration.declarations) rememberAlias(item, insideLive, insideMethods);
			}
		}
		return { insideLive, insideMethods };
	};
	/** @param {any} node @param {Set<string>} live @param {Set<string>} methods @returns {boolean} */
	const visit = (node, live, methods) => {
		if (!node || typeof node !== 'object') return false;
		if (node.type === 'BlockStatement') {
			const { insideLive, insideMethods } = scopeFor(node.body, live, methods);
			return node.body.some(statement => visit(statement, insideLive, insideMethods));
		}
		if (node.type === 'SwitchStatement') {
			if (visit(node.discriminant, live, methods)) return true;
			const statements = node.cases.flatMap(item => item.consequent);
			const { insideLive, insideMethods } = scopeFor(statements, live, methods);
			return node.cases.some(item => visit(item.test, insideLive, insideMethods) || item.consequent.some(statement => visit(statement, insideLive, insideMethods)));
		}
		if (node.params && node.body && /Function|Method/.test(node.type)) {
			const insideLive = new Set(live), insideMethods = new Set(methods);
			hide(node.id, insideLive, insideMethods);
			for (const param of node.params) hide(param, insideLive, insideMethods);
			return visit(node.body, insideLive, insideMethods);
		}
		if (node.type === 'CatchClause') {
			const insideLive = new Set(live), insideMethods = new Set(methods);
			hide(node.param, insideLive, insideMethods);
			return visit(node.body, insideLive, insideMethods);
		}
		if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
			if (visit(node.right, live, methods)) return true;
			const insideLive = new Set(live), insideMethods = new Set(methods);
			if (node.left.type === 'VariableDeclaration') {
				for (const item of node.left.declarations) hide(item.id, insideLive, insideMethods);
			}
			return visit(node.body, insideLive, insideMethods);
		}
		if (node.type === 'ForStatement') {
			const insideLive = new Set(live), insideMethods = new Set(methods);
			if (node.init?.type === 'VariableDeclaration') {
				for (const item of node.init.declarations) hide(item.id, insideLive, insideMethods);
			}
			return visit(node.init, insideLive, insideMethods) || visit(node.test, insideLive, insideMethods) || visit(node.update, insideLive, insideMethods) || visit(node.body, insideLive, insideMethods);
		}
		if (node.type === 'VariableDeclaration') {
			for (const item of node.declarations) {
				if (visit(item.init, live, methods)) return true;
				if (node.kind === 'const') rememberAlias(item, live, methods);
			}
			return false;
		}
		if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
			const callee = _unwrapTypedExpression(node.callee);
			if ((methodMember(callee, live) || (callee?.type === 'Identifier' && methods.has(callee.name))) && accept(node)) return true;
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) {
				for (const child of value) if (child?.type && visit(child, live, methods)) return true;
			} else if (value?.type && visit(value, live, methods)) return true;
		}
		return false;
	};
	return visit({ type: 'BlockStatement', body }, liveNames, new Set());
}

/** @param {string} source @param {string} file */
export function _liveMiddlewareInSource(source, file) {
	return _liveCallInSource(source, file, 'middleware');
}

/** @typedef {{ name: string, local: string, init: any, settled: boolean, statement: any, nameEnd: number }} ExportedValue */

/**
 * The values that a module exports by name: `export const a = 1`, each further
 * name of such a line, and `export { a as b }` for a name of the module.
 * `settled` says that the name never holds another value, `nameEnd` where the
 * name ends in its declaration, 0 in a list.
 * @param {any[]} body @param {ReturnType<typeof _moduleNames>} names
 * @returns {ExportedValue[]}
 */
function _exportedNames(body, { bindings, unset }) {
	/** @type {ExportedValue[]} */
	const listed = [];
	/** @type {ExportedValue[]} */
	const declared = [];
	for (const statement of body) {
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type' || statement.source) continue;
		if (statement.declaration?.type === 'VariableDeclaration') {
			for (const { id, init } of statement.declaration.declarations) {
				if (id.type !== 'Identifier' || !init) continue;
				const own = statement.declaration.kind === 'const' ? init : bindings.get(id.name);
				declared.push({ name: id.name, local: id.name, init: own ?? init, settled: own !== undefined, statement, nameEnd: id.start + id.name.length });
			}
		}
		for (const spec of statement.specifiers) {
			if (spec.type !== 'ExportSpecifier' || spec.exportKind === 'type') continue;
			const init = bindings.get(spec.local.name);
			if (init && !unset.has(spec.local.name)) listed.push({ name: spec.exported.name ?? spec.exported.value, local: spec.local.name, init, settled: true, statement, nameEnd: 0 });
		}
	}
	return [...declared, ...listed];
}

/**
 * The exports that `_exportedNames` cannot give one value: a variable that is
 * assigned later or more than once, and the parts of a pattern.
 * @param {any[]} body @param {ReturnType<typeof _moduleNames>} names
 */
function _openExports(body, { bindings, several, unset }) {
	/** @type {Array<{ name: string, value: any, part?: boolean }>} */
	const found = [];
	/** @param {string} name @param {string} local */
	const add = (name, local) => {
		if (several.has(local)) found.push({ name, value: several.get(local) });
		else if (unset.has(local)) found.push({ name, value: bindings.get(local) });
	};
	for (const statement of body) {
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type' || statement.source) continue;
		if (statement.declaration?.type === 'VariableDeclaration') for (const { id, init } of statement.declaration.declarations) {
			if (id.type === 'Identifier') add(id.name, id.name);
			else _patternNames(id, name => found.push({ name, value: [init, id], part: true }));
		}
		for (const spec of statement.specifiers) if (spec.type === 'ExportSpecifier') add(spec.exported.name ?? spec.exported.value, spec.local.name);
	}
	return found;
}

/**
 * The expression that each exported name of a module stands for, or null when
 * the module does not parse.
 * @param {string} source
 */
export function _exportInitializers(source) {
	const body = _parseModule(source);
	if (!body) return null;
	const names = _moduleNames(body), { bindings } = names;
	return new Map(_exportedNames(body, names).map(({ name, init }) => [name, _followNames(init, bindings)]));
}

/** What a name of the module stands for, through other names. @param {any} expression @param {Map<string, any>} bindings */
function _followNames(expression, bindings) {
	let value = _unwrapTypedExpression(expression);
	// A longer chain would repeat a name.
	for (let left = bindings.size; value?.type === 'Identifier' && left > 0 && bindings.has(value.name); left--) value = _unwrapTypedExpression(bindings.get(value.name));
	return value;
}

/** Forget the tree of the last module. */
export function _forgetParsed() {
	_lastParsed = { source: '', body: null };
}

/**
 * Read a module once: the names it exports itself, the modules it passes on
 * with `export *`, and what each of its exports can be. A name it does not
 * export itself can come from any module it passes on. All are empty when the
 * module cannot be parsed.
 * @param {string} source
 */
export function _moduleExports(source) {
	const body = _parseModule(source) ?? [];
	/** @type {ReturnType<typeof _moduleNames> | undefined} */
	let names;
	/** @param {any} node */
	const valuesOf = (node) => _possibleValues(node, names ??= _moduleNames(body));
	/** @param {any} node */
	const nameOf = (node) => node.name ?? node.value;
	/** @type {string[]} */
	const stars = [];
	/** @type {Map<string, () => PossibleValue[]>} */
	const exported = new Map();
	for (const { type, exportKind, declaration, specifiers, source: from } of body) {
		if (exportKind === 'type') continue;
		if (type === 'ExportAllDeclaration') stars.push(from.value);
		else if (type === 'ExportDefaultDeclaration') exported.set('default', () => valuesOf(declaration));
		if (type !== 'ExportNamedDeclaration') continue;
		if (declaration?.id) exported.set(declaration.id.name, () => []);
		for (const { id } of declaration?.declarations ?? []) {
			_patternNames(id, name => exported.set(name, () => id.type === 'Identifier' ? valuesOf(id) : []));
		}
		for (const spec of specifiers) {
			if (spec.exportKind === 'type') continue;
			exported.set(nameOf(spec.exported), () => spec.type !== 'ExportSpecifier' ? []
				: from ? [{ from: from.value, name: nameOf(spec.local) }] : valuesOf(spec.local));
		}
	}
	return {
		// Without the names that only a string can write.
		names: [...exported.keys()].filter(name => name !== 'default' && /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name)),
		stars,
		/** @param {string} name @returns {PossibleValue[]} */
		values: (name) => exported.get(name)?.() ?? (name === 'default' ? [] : stars.map(from => ({ from, name })))
	};
}

/** @typedef {{ name: string, wrapped: boolean, values: PossibleValue[] }} UnreadExport */

/** @typedef {{ from: number, to: number, start?: number, end?: number, prefix?: string }} StreamEdit */

/** A declaration as the patterns find it, up to the opening parenthesis. */
const _PLAIN_DECLARATION_RE = /^\s*=\s*(?:live(?:\.\w+)*|pipe)\s*\($/;

/** Does the module import from the app, and export such a name or a wrapped one? @param {string} source */
function _mayExportImport(source) {
	return /\bfrom\s*['"](?!svelte-realtime)/.test(source)
		&& (/\blive\s*\.\s*(?:public|volatile|gate|scoped|breaker|deprecate|validated|rateLimit|idempotent|lock)\b|\b(?:live|pipe)\s*\(\s*[\w$]/.test(source)
			|| /\bexport\s+const\s+\w+[^=\n]*=\s*[\w$.]+\s*(?:;|\n|$)/.test(source));
}

/**
 * Which call of an export the scanners get to see: the declaration inside
 * wrappers that keep its kind, otherwise the outermost call. Null stands for a
 * namespace that a deprecated export keeps from clients, undefined for a value
 * that is no `live` call.
 * @param {any} init @param {any} call @param {string | null} kind @param {string[]} wrappers @param {Map<string, any>} bindings
 */
function _shownCall(init, call, kind, wrappers, bindings) {
	const quiet = wrappers.every(name => name === 'public' || name === 'deprecate');
	if (kind !== null) {
		if (kind === 'upload' || wrappers.length === 0 || (quiet && (kind === 'binary' || _isJob(call)))) return call;
		if (_STREAM_KINDS.has(kind) && !wrappers.includes('live') && !wrappers.includes('volatile')) return call;
		if (_NON_CALLABLE_KINDS.has(kind) && !_isJob(call) && wrappers.includes('deprecate')) return null;
	}
	const outer = _followNames(init, bindings);
	return _inlineLiveCallName(outer) === null ? undefined : outer;
}

const _SETTLED_VALUES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'ObjectExpression', 'ArrayExpression']);

/**
 * What an expression stands for, through names, keys and indexes of the module.
 * `open` holds what it is taken from when only running the module tells which
 * part it is. Nothing at all means that another file or function decides.
 * @param {any} node @param {ReturnType<typeof _moduleNames>} names @param {number} [left]
 * @returns {{ value?: any, open?: any }}
 */
function _behind(node, names, left = 100) {
	const value = _unwrapTypedExpression(node);
	if (!value || left === 0) return {};
	if (value.type === 'Identifier') {
		if (names.bindings.has(value.name)) return _behind(names.bindings.get(value.name), names, left - 1);
		if (names.several.has(value.name)) return { open: names.several.get(value.name) };
		return names.functions.has(value.name) ? { value } : {};
	}
	if (value.type === 'AwaitExpression') return _behind(value.argument, names, left - 1);
	if (value.type === 'CallExpression') return _inlineLiveCallName(value) === null ? {} : { value };
	if (_SETTLED_VALUES.has(value.type)) return { value };
	if (value.type !== 'MemberExpression' && value.type !== 'OptionalMemberExpression') return { open: value };
	const from = _behind(value.object, names, left - 1), holder = from.value;
	if (holder?.type !== 'ObjectExpression' && holder?.type !== 'ArrayExpression') return from.open ? from : {};
	/** @param {any} key @param {boolean} computed */
	const text = (key, computed) => (key.type === 'Identifier' && !computed ? key.name : key.type === 'StringLiteral' || key.type === 'NumericLiteral' ? String(key.value) : null);
	const key = text(value.property, value.computed);
	const parts = holder.elements ?? holder.properties;
	if (key === null || parts.some((/** @type {any} */ part) => part?.type === 'SpreadElement' || (part?.computed && text(part.key, true) === null))) return { open: holder };
	if (holder.elements) return holder.elements[Number(key)] ? _behind(holder.elements[Number(key)], names, left - 1) : {};
	const part = holder.properties.findLast((/** @type {any} */ each) => text(each.key, each.computed) === key);
	return !part ? {} : part.type === 'ObjectMethod' ? { value: part } : _behind(part.value, names, left - 1);
}

/** Can the module export the upload, binary function or stream of another one? @param {string} source */
function _mayHoldEndpoint(source) {
	return /\b(?:live\s*\.\s*(?:public|gate|scoped|breaker|deprecate|validated|rateLimit|idempotent|lock|binary)|pipe|upload)\b/.test(source)
		|| _mayExportImport(source);
}

/**
 * Read the exports of a live module: what each declares, and how to show it to
 * the scanners in the one form that they look for.
 * @param {string} source
 * @param {string} [file]
 */
function _inspectExports(source, file) {
	if (!/\b(?:live|pipe|default)\b/.test(source)) return;
	const body = _parseModule(source);
	if (!body) return null;
	const names = _moduleNames(body);
	const { bindings } = names;
	const readsImports = _mayHoldEndpoint(source);
	/** @type {Map<string, string>} */
	const locals = new Map();
	/** The calls that some export already declares, of those that have one path. */
	const declared = new Set();
	/** @type {Array<{ name: string, jobs: Set<any>, part?: boolean }>} */
	const jobs = [];
	/** @type {UnreadExport[]} */
	const unread = [];
	const inFile = file ? ' in ' + file : '';
	/** @type {StreamEdit[]} */
	const edits = [];
	let publicMarked = false;
	/** @param {any} node @param {string} where */
	const assertTarget = (node, where) => {
		const target = _inlineLiveCallName(_unwrapInlineHandler(node, bindings));
		if (target !== null && _COMPLETED_DECLARATIONS.has(target)) {
			throw new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER, ' (' + where + inFile + ')'));
		}
	};
	/** @param {any} node @param {string} where */
	const assertLoaderTransport = (node, where) => {
		const transport = _inlineLiveCallName(_unwrapInlineHandler(node, bindings));
		if (transport === 'binary' || transport === 'upload') {
			throw new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER, ' (' + where + inFile + ')'));
		}
	};
	/** @param {string} wrapper @param {string} name */
	const refuseUpload = (wrapper, name) => {
		throw new Error('[svelte-realtime] ' + (wrapper === 'pipe' ? '' : 'live.') + wrapper + '() cannot wrap live.upload() (export ' + name + inFile + ')\n  See: https://svti.me/uploads');
	};
	/**
	 * Show an export as `export const name = live.kind(...)`. The text of a line
	 * that begins this way stays as it is.
	 * @param {ExportedValue} exported @param {any} call @param {string} kind
	 */
	const declare = ({ name, local, init, statement, nameEnd }, call, kind) => {
		const start = _skipBlank(source, call.typeParameters?.end ?? call.callee.end), end = call.end;
		if (local !== name) locals.set(name, local);
		const prefix = ' = ' + _plainCallee(call, kind);
		if (!nameEnd || !/^export\s+const\s+$/.test(source.slice(statement.start, nameEnd - name.length))) {
			edits.push({ from: statement.end, to: statement.end, prefix: '\nexport const ' + name + prefix, start, end });
		} else if (!_PLAIN_DECLARATION_RE.test(source.slice(nameEnd, start + 1))) {
			edits.push({ from: nameEnd, to: init.end, prefix, start, end });
		}
	};
	let hasDefault = false;
	for (const statement of body) {
		// Babel also returns TSInterfaceDeclaration here for a type-only default.
		if (statement.type === 'ExportDefaultDeclaration' && /** @type {string} */ (statement.declaration.type) !== 'TSInterfaceDeclaration') hasDefault = true;
		if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
			for (const spec of statement.specifiers) {
				if (spec.type === 'ExportSpecifier' && spec.exportKind === 'type') continue;
				if (spec.exported.type === 'Identifier' ? spec.exported.name === 'default' : spec.exported.value === 'default') hasDefault = true;
			}
		}
		if (statement.type === 'ExportDefaultDeclaration') jobs.push({ name: 'default', jobs: _jobsIn(statement.declaration, names) });
	}
	for (const { name, value, part } of _openExports(body, names)) jobs.push({ name, jobs: _jobsIn(value, names), part });
	for (const exported of _exportedNames(body, names)) {
		const { name, init } = exported;
		jobs.push({ name, jobs: _jobsIn(init, names) });
		// The build says elsewhere that $live has no default export.
		if (name === 'default') continue;
		/** @type {string[]} */
		const wrappers = [];
		const call = _unwrapInlineHandler(init, bindings, wrappers);
		const kind = _inlineLiveCallName(call);
		if (readsImports && (kind === null || (kind === 'binary' && wrappers.some(name => name !== 'public' && name !== 'deprecate')))) {
			const values = _possibleValues(call, names);
			if (values.length) unread.push({ name, wrapped: wrappers.length > 0, values });
		}
		if (wrappers.includes('public') && (!kind || _STREAM_KINDS.has(kind) || kind === 'binary' || kind === 'upload')) {
			publicMarked = true;
		}
		if (kind && _COMPLETED_DECLARATIONS.has(kind)) {
			const rpc = wrappers.findLast(name => _RPC_WRAPPER_KINDS.has(name));
			if (rpc) throw new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER,
				' (live.' + rpc + '(), export ' + name + inFile + ')'));
		}
		let target = exported.settled ? _shownCall(init, call, kind, wrappers, bindings) : undefined;
		// Neither of these wrappers makes a job callable. The scanners would take it for a call.
		if (target && kind === null && wrappers.every(name => name === 'public' || name === 'deprecate')) {
			const behind = _behind(call, names), { value } = behind;
			const open = behind.open ?? (value?.type === 'ObjectExpression' || value?.type === 'ArrayExpression' ? value : undefined);
			/** @type {string[]} */
			const inside = [];
			if (open) {
				for (const job of _jobsIn(open, names)) throw _callableJob(name, wrappers[0], _plainCallee(job, /** @type {string} */ (_inlineLiveCallName(job))), file);
			}
			// The text that the scanners knew before stays as it is, and nothing is added to it.
			if (open || !value) target = undefined;
			else if (_isJob(_unwrapInlineHandler(value, bindings, inside)) && !inside.includes('live')) target = null;
		}
		if (target === null && exported.nameEnd > 0) edits.push({ from: init.start, to: init.end, prefix: 'void 0' });
		else if (target) {
			// A wrapper makes an endpoint of its own out of a stream.
			const single = target === call && (_isJob(call) || (!wrappers.length && kind !== null && kind !== 'live' && kind !== 'binary' && kind !== 'upload'));
			// A further name must not leave a wrapped job behind, which would pass for a call.
			if (single && declared.has(call)) {
				if (exported.nameEnd > 0) edits.push({ from: init.start, to: init.end, prefix: 'void 0' });
			} else if (_isValidExportName(name, file ?? 'A live module')) {
				if (single) declared.add(call);
				declare(exported, target, /** @type {string} */ (_inlineLiveCallName(target)));
			}
		}
		if (kind === 'upload') {
			const refused = wrappers.find(name => !_UPLOAD_WRAPPER_KINDS.has(name));
			if (refused) refuseUpload(refused, name);
		}
		if (kind === 'binary' && _inlineLiveCallName(_unwrapInlineHandler(call.arguments[0], bindings)) === 'upload') refuseUpload(kind, name);
		if (kind === 'binary' || kind === 'upload') assertTarget(call.arguments[0], 'live.' + kind + '(), export ' + name);
		else if (kind === 'stream' || kind === 'derived') assertLoaderTransport(call.arguments[1], 'live.' + kind + '() loader, export ' + name);
		else if (kind === 'room' || kind === 'multiplayer') {
			const config = _inlineObjectProperties(call.arguments[0]);
			assertLoaderTransport(config.get('init'), 'live.' + kind + '() loader, export ' + name);
			for (const [key, action] of _inlineObjectProperties(config.get('actions'))) {
				if (!_validSegmentReVite.test(key)) continue;
				assertTarget(action, 'live.' + kind + '() action ' + JSON.stringify(key) + ', export ' + name);
			}
		}
	}
	for (const { name, jobs: held, part } of jobs) {
		for (const job of held) if (!declared.has(job)) {
			const own = [...bindings].find(([, init]) => _unwrapInlineHandler(init, bindings) === job)?.[0];
			throw _unregisteredJob(name, own ?? (part ? '' : name), _plainCallee(job, /** @type {string} */ (_inlineLiveCallName(job))), file);
		}
	}
	return { hasDefault, edits: edits.sort((a, b) => a.from - b.from), publicMarked, unread, locals };
}

/** @param {string} name @param {string} wrapper @param {string} callee @param {string | undefined} file */
function _callableJob(name, wrapper, callee, file) {
	return new Error(`[svelte-realtime] ${file ?? 'A live module'} exports '${name}' with a live.${wrapper}() around a value that can be a ${callee}(), so a page could run the job. ` +
		`Wrap the handler itself, as in: export const ${name} = live.${wrapper}(live(...))\n  See: https://svti.me/vite`);
}

/** @param {string} name @param {string} own the name that the job has in the module @param {string} callee @param {string | undefined} file */
function _unregisteredJob(name, own, callee, file) {
	const plain = _isStubName(own) ? own : 'nightly';
	return new Error(`[svelte-realtime] ${file ?? 'A live module'} exports '${name}' with a ${callee}() that cannot be registered, so it would never run. ` +
		`Export the call by itself, as in: export const ${plain} = ${callee}(...)\n  See: https://svti.me/vite`);
}

// Copy the same underlying declaration into both views, preserving matching
// offsets even when the initializer is only a short alias of a long call.
/** @param {string} source @param {StreamEdit[]} edits */
function _applyStreamEdits(source, edits) {
	let result = '';
	let last = 0;
	for (const edit of edits) {
		result += source.slice(last, edit.from) + (edit.prefix ?? '');
		if (edit.start !== undefined) result += source.slice(edit.start, edit.end);
		last = edit.to;
	}
	return result + source.slice(last);
}

/**
 * Declarations, the registry and both stubs inspect the same exports. Reuse
 * only the compact result, never the parser tree or diagnostics.
 * @param {string} source
 * @param {string} [file]
 */
function _inspectOnce(source, file) {
	let inspected = _exportInspections.get(source);
	if (inspected === undefined) {
		inspected = _inspectExports(source, file);
		if (inspected) {
			if (_exportInspections.size >= 512) _exportInspections.delete(/** @type {string} */ (_exportInspections.keys().next().value));
			_exportInspections.set(source, inspected);
		}
	}
	return inspected;
}

/**
 * The exports whose endpoint kind this module's text does not settle.
 * @param {string} source
 * @param {string} [file]
 * @returns {UnreadExport[]}
 */
export function _unreadExports(source, file) {
	return _inspectOnce(source, file)?.unread ?? [];
}

// - Live source ---------------------------------------------------------------

const _PUBLIC_EXPORT_RE = /export\s+const\s+\w+\s*=\s*live\.public\s*\(/;

/**
 * The two views of a live module every scanner reads, of the same length so an
 * offset found in one is the same place in the other:
 * - `scan`: declarations inside comments and strings hidden. Scanners use it
 *   only to find declarations and read their names.
 * - `text`: the source as written. Values, options, topics and types are read
 *   from it, at the offsets found in `scan` (see `_locate`).
 * In both, supported wrappers around inline streams and local constants
 * read as the stream they wrap. `publicMarked` says whether the module exports a
 * `live.public(...)`, wrapped stream or not, which suppresses the missing-guard
 * warning.
 * @param {string} source
 * @param {string} [file]
 * `locals` gives the name in the module of each export that it has under another.
 * @returns {{ scan: string, text: string, publicMarked: boolean, hasDefault: boolean, locals?: Map<string, string> }}
 */
export function _liveSource(source, file) {
	const inspected = _inspectOnce(source, file);
	const hasDefault = inspected?.hasDefault ?? false;
	if (hasDefault && file && !_warnedExports.has('default\0' + file)) {
		_warnedExports.add('default\0' + file);
		console.warn(`[svelte-realtime] ${file} has a default export that is unavailable through $live. Use a named export such as export const feed = live.stream(...) and import { feed } instead.`);
	}
	const hidden = _hideNonCodeExports(source, file);
	let scan = hidden;
	let text = source;
	let publicMarked = inspected?.publicMarked ?? false;
	if (inspected === null) {
		const recovery = _streamWrapperCuts(hidden, file);
		publicMarked = recovery.publicMarked;
		scan = _applyCuts(hidden, recovery.cuts);
		text = _applyCuts(source, recovery.cuts);
	} else if (inspected?.edits.length) {
		scan = _applyStreamEdits(hidden, inspected.edits);
		text = _applyStreamEdits(source, inspected.edits);
	}
	_rememberScan(text, scan);
	return { scan, text, hasDefault, locals: inspected?.locals, publicMarked: publicMarked || _PUBLIC_EXPORT_RE.test(scan) };
}
