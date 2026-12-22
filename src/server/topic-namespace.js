// @ts-check
//
// Reads the texts that every name of a topic function contains from its source:
// 'chat:' in front and ':log' at the end for (ctx, id) => 'chat:' + check(id) +
// ':log'. Calling the function cannot settle that, because it only shows one
// branch and the values captured variables have at that moment. Whatever this
// reader does not understand yields null, never a guess.

const TOKEN = /(\s+|\/\/.*|\/\*[^]*?\*\/)|([\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{M}\p{Nd}\p{Pc}$\u200c\u200d]*)|(\d[\w.]*|\.\d\w*)|'([^'\\\n]*)'|"([^"\\\n]*)"|(\?\.(?!\d)|=>|[=!]==?|[<>]=|\?\?|&&|\|\||[-+*/%&|^~!<>=?:;,.()[\]{}])/uy;
const REGEX = /\/(?:[^/\\[\r\n]|\\.|\[(?:[^\]\\\r\n]|\\.)*\])+\/\p{L}*/uy;
const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);
/** Operators that keep a text in front once 'text' + has been read. */
const AFTER_TEXT = new Set(['+', '*', '/', '%', '!', '~', '.', '?.']);
const SEPARATOR = /[/:]/;
const WORD_OPERATORS = new Set(['in', 'instanceof', 'yield', 'await', 'function', 'class', 'async']);
/** Words an operand has to follow. */
const BEFORE_OPERAND = new Set(['return', 'typeof', 'void', 'delete', 'new', 'in', 'of', 'instanceof', 'throw', 'case', 'else', 'do', 'yield', 'await']);
/** Methods whose text argument does not get into the result. */
const ASKING = new Set(['split', 'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf']);
/** Those that can also be the name of a variable. */
const MAYBE_NAMES = new Set(['of', 'yield', 'await']);

/**
 * `texts` are the literal parts of a string or template, with a substitution
 * between each two, `line` a line break in front of the token, `apart` a text
 * with a separator that no form contains, `within` one in a substitution, `inner`
 * what the substitutions consist of, `end` the token behind the closing bracket's.
 * @typedef {{ kind: 'word' | 'literal' | 'text' | 'mark', value: string, texts: string[], line: boolean, apart: boolean, within: boolean, inner: Token[][], end: number }} Token
 * @typedef {{ texts: string[], whole: boolean }} Form - the texts in the order of the name, the first in front and the last at the end;
 *   `whole` when there is nothing else in it
 */

/** @param {Token | undefined} token @param {string} value */
const isMark = (token, value) => token?.kind === 'mark' && token.value === value;

/** Whether the word at `i` names a property. @param {Token[]} tokens @param {number} i */
const isMember = (tokens, i) => isMark(tokens[i - 1], '.') || isMark(tokens[i - 1], '?.');

/** @param {string} source @param {number} at @param {boolean} nested stop at the brace that closes a substitution @returns {{ tokens: Token[], at: number } | null} */
function tokenize(source, at, nested) {
	/** @type {Token[]} */
	const tokens = [];
	/** @type {number[]} Index of the opening token per nesting level */
	const levels = [];
	let line = false;
	/** @param {Token['kind']} kind @param {string} value @param {string[]} [texts] @param {boolean} [apart] */
	const add = (kind, value, texts = [value], apart = kind === 'text' && SEPARATOR.test(value)) => { tokens.push({ kind, value, texts, line, apart, within: false, inner: [], end: -1 }); line = false; };
	while (at < source.length) {
		if (source[at] === '`') {
			let from = ++at;
			/** @type {string[]} */
			const texts = [];
			/** @type {Token[][]} */
			const inner = [];
			for (;; at++) {
				if (at >= source.length || source[at] === '\\' || source[at] === '\r') return null;
				if (source[at] === '`') break;
				if (source[at] !== '$' || source[at + 1] !== '{') continue;
				texts.push(source.slice(from, at));
				const read = tokenize(source, at + 2, true);
				if (read === null) return null;
				at = read.at;
				from = at + 1;
				setAside(read.tokens);
				inner.push(read.tokens);
			}
			texts.push(source.slice(from, at));
			const within = inner.some(tokens => tokens.some(token => token.apart));
			add('text', '', texts, within || SEPARATOR.test(texts.join('')));
			Object.assign(tokens[tokens.length - 1], { within, inner });
			at++;
			continue;
		}
		TOKEN.lastIndex = at;
		const match = TOKEN.exec(source);
		if (match === null) return null;
		at = TOKEN.lastIndex;
		if (match[1] !== undefined) { if (/[\n\r\u2028\u2029]/.test(match[1])) line = true; }
		else if (match[2] !== undefined) add('word', match[2]);
		else if (match[3] !== undefined) add('literal', match[3]);
		else if (match[4] !== undefined || match[5] !== undefined) add('text', match[4] ?? match[5]);
		else {
			const mark = match[6];
			if (CLOSE.has(mark)) {
				if (nested && mark === '}' && levels.length === 0) return { tokens, at: at - 1 };
				const opened = levels.pop();
				if (opened === undefined) return null;
				tokens[opened].end = tokens.length;
			}
			// Division or a regular expression: what stands in front settles it,
			// except for a closing bracket, which can also end an if (...) or a block.
			const last = tokens[tokens.length - 1];
			if (mark === '/' && (last === undefined || (last.kind === 'mark' ? last.value !== ']' : last.kind === 'word' && BEFORE_OPERAND.has(last.value) && !isMember(tokens, tokens.length - 1)))) {
				// Behind i++ it is a division.
				if (MAYBE_NAMES.has(last?.value ?? '') || last?.value === ')' || last?.value === '}' || ((last?.value === '+' || last?.value === '-') && tokens.at(-2)?.value === last.value)) return null;
				REGEX.lastIndex = at - 1;
				const regex = REGEX.exec(source);
				if (regex === null) return null;
				at = REGEX.lastIndex;
				add('literal', regex[0]);
				continue;
			}
			if (OPEN.has(mark)) levels.push(tokens.length);
			add('mark', mark);
		}
	}
	return nested || levels.length !== 0 ? null : { tokens, at };
}

/**
 * What the names look like that the expression in [from, to) can result in.
 * @param {Token[]} tokens @param {number} from @param {number} to
 * @returns {Form[] | null}
 */
function formsOf(tokens, from, to) {
	while (isMark(tokens[from], '(') && tokens[from].end === to - 1) { from++; to--; }
	let question = -1, colon = -1, depth = 0, assigned = false;
	for (let i = from; i < to; i = OPEN.has(tokens[i].value) && tokens[i].kind === 'mark' ? tokens[i].end + 1 : i + 1) {
		const { kind, value } = tokens[i];
		if (kind !== 'mark') continue;
		// The last operand of a comma is the result.
		if (value === ',') return formsOf(tokens, i + 1, to);
		if (value === '?') { if (question === -1) question = i; else depth++; }
		else if (value === ':' && question !== -1 && colon === -1) { if (depth === 0) colon = i; else depth--; }
		else if (value === '=') assigned = true;
	}
	// name += 'a' starts with what the name had before.
	if (assigned) return null;
	if (question !== -1) {
		if (colon === -1) return null;
		const yes = formsOf(tokens, question + 1, colon), no = formsOf(tokens, colon + 1, to);
		return yes && no && [...yes, ...no];
	}
	// The operands of the outermost +, joined from left to right behind a text.
	const texts = [''];
	let whole = true;
	for (let first = from, i = from; i <= to; i++) {
		if (i < to && !isMark(tokens[i], '+')) {
			// 'a' + b ? c : d and 'a' + b || c do not start with 'a'.
			const { kind, value } = tokens[i];
			if (kind === 'mark' ? !AFTER_TEXT.has(value) && !OPEN.has(value) : kind === 'word' && WORD_OPERATORS.has(value) && !isMember(tokens, i)) return null;
			if (kind === 'mark' && OPEN.has(value)) i = tokens[i].end;
			continue;
		}
		if (i === first) return null;
		const text = i === first + 1 && tokens[first].kind === 'text' ? tokens[first] : null;
		if (text !== null) text.apart = text.within;
		const [start, ...rest] = text?.texts ?? ['', ''];
		texts[texts.length - 1] += start;
		if (texts[0] === '' && rest.length !== 0) return null;
		if (rest.length !== 0) whole = false;
		for (const text of rest) {
			if (texts[texts.length - 1] === '') texts[texts.length - 1] = text;
			else texts.push(text);
		}
		first = i + 1;
	}
	return texts[0] === '' ? null : [{ texts, whole }];
}

/** Whether a token at `i` starts a new statement after a line break. @param {Token[]} tokens @param {number} i */
function newStatement(tokens, i) {
	const { line, kind, value } = tokens[i], before = tokens[i - 1];
	return line && (kind !== 'mark' || value === '{' || value === '!' || value === '~') &&
		(before.kind === 'mark' ? CLOSE.has(before.value) : before.kind !== 'word' || !BEFORE_OPERAND.has(before.value));
}

/** Leave out the texts of errors, conditions and questions, which no name contains. @param {Token[]} tokens */
function setAside(tokens) {
	for (let i = 1; i < tokens.length; i++) {
		const { kind, value } = tokens[i - 1];
		if (/^[!=]==?$/.test(value) || value === 'case') tokens[i].apart = false;
		if (/^[!=]==?$/.test(tokens[i].value)) tokens[i - 1].apart = false;
		if (kind !== 'word') continue;
		let end = i;
		if (value === 'throw' && !isMember(tokens, i - 1)) {
			while (end < tokens.length && !isMark(tokens[end], ';') && !isMark(tokens[end], '}') && (end === i || !newStatement(tokens, end))) {
				end = tokens[end].end === -1 ? end + 1 : tokens[end].end + 1;
			}
		} else if (isMark(tokens[i], '(') && (isMember(tokens, i - 1) ? ASKING.has(value) : value === 'if' && !tokens.slice(i, tokens[i].end).some(token => isMark(token, '=')))) end = tokens[i].end;
		for (let k = i; k < end; k++) tokens[k].apart = false;
	}
}

/**
 * Whether the function takes a value out of an argument, an object or a list.
 * Calls with the parts of a name cannot show what it makes then.
 * @param {Token[]} tokens @param {number} open - the bracket in front of the parameters
 */
function takesApart(tokens, open) {
	const names = new Set(), { end } = tokens[open];
	let context = true;
	for (let i = open + 1; i < end; i = tokens[i].end === -1 ? i + 1 : tokens[i].end + 1) {
		const { kind, value } = tokens[i], before = tokens[i - 1];
		if (isMark(before, '(') || isMark(before, ',')) {
			// The list of rest parameters holds the arguments themselves.
			if (!context && kind === 'mark' && value !== '.') return true;
			if (!context && kind === 'word') names.add(value);
		}
		if (value === ',' && kind === 'mark') context = false;
	}
	return names.size !== 0 && takesFrom(tokens, end + 1, names);
}

/** @param {Token[]} tokens @param {number} from @param {Set<string>} names @returns {boolean} */
function takesFrom(tokens, from, names) {
	for (let i = from; i < tokens.length; i++) {
		if (tokens[i].inner.some(inner => takesFrom(inner, 0, names))) return true;
		if (tokens[i].kind !== 'word' || !names.has(tokens[i].value) || isMember(tokens, i)) continue;
		const at = isMark(tokens[i + 1], '?.') ? i + 2 : i + 1;
		if (isMark(tokens[at], '[')) return true;
		const member = tokens[at > i + 1 ? at : at + 1]?.value ?? '';
		if ((at > i + 1 || isMark(tokens[at], '.')) && !(member in String.prototype || member in Number.prototype)) return true;
		if (isMark(tokens[i - 1], '=') && (isMark(tokens[i - 2], '}') || isMark(tokens[i - 2], ']'))) return true;
	}
	return false;
}

/**
 * @param {Function} factory
 * @returns {{ forms: Form[], more: boolean, apart: boolean } | null}
 *   `more`: other texts with a separator can get into a name, as a part of a value; `apart`: see takesApart
 */
export function readNamespace(factory) {
	const read = tokenize(Function.prototype.toString.call(factory), 0, false);
	if (read === null) return null;
	const { tokens } = read;
	let at = 0;
	if (tokens[0]?.kind === 'word' && tokens[0].value === 'function') at++;
	if (tokens[at]?.kind === 'word') at++;
	const open = isMark(tokens[at], '(') ? at : -1;
	if (open !== -1) at = tokens[open].end + 1;
	else if (at !== 1) return null;
	if (isMark(tokens[at], '=>')) at++;
	/** @type {[number, number][]} */
	const results = [];
	if (!isMark(tokens[at], '{')) results.push([at, tokens.length]);
	else {
		const end = tokens[at].end;
		if (end !== tokens.length - 1) return null;
		for (let i = at + 1; i < end; i++) {
			const { kind, value } = tokens[i];
			// Nested functions return to their own callers. Anything that merely
			// looks like one is read as well, which can only add texts.
			if (isMark(tokens[i], '=>') && isMark(tokens[i + 1], '{')) { i = tokens[i + 1].end; continue; }
			if (kind !== 'word' || isMember(tokens, i)) continue;
			if (value === 'function' && (tokens[i + 1].kind === 'word' || isMark(tokens[i + 1], '(') || isMark(tokens[i + 1], '*'))) {
				let open = i + 1;
				while (open < end && !isMark(tokens[open], '(')) open++;
				const body = tokens[open]?.end + 1;
				if (!isMark(tokens[body], '{')) return null;
				i = tokens[body].end;
				continue;
			}
			if (value !== 'return') continue;
			let stop = i + 1;
			if (tokens[stop].line || isMark(tokens[stop], ';') || isMark(tokens[stop], '}')) continue;
			while (stop < end && !isMark(tokens[stop], ';') && !isMark(tokens[stop], '}') && (stop === i + 1 || !newStatement(tokens, stop))) {
				stop = OPEN.has(tokens[stop].value) && tokens[stop].kind === 'mark' ? tokens[stop].end + 1 : stop + 1;
			}
			results.push([i + 1, stop]);
		}
	}
	/** @type {Form[]} */
	const forms = [];
	for (const [from, to] of results) {
		if (from >= to) return null;
		const found = formsOf(tokens, from, to);
		if (found === null) return null;
		forms.push(...found);
	}
	if (forms.length === 0) return null;
	setAside(tokens);
	return { forms, more: tokens.some(token => token.apart), apart: open !== -1 && takesApart(tokens, open) };
}
