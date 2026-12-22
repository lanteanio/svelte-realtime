import { createRequire } from 'node:module';
import { types } from 'node:util';

const requireParser = createRequire(import.meta.url);
const expressions = new WeakMap();
/** @type {WeakMap<Function, { factory: Function, suffix: string }>} */
const suffixes = new WeakMap();

// Only these library wrappers append a fixed suffix to an already checked
// name. Do not lose the provenance of the base by checking the string again.
export function topicSuffix(resolve, factory, suffix) {
	const wrapper = (ctx, ...args) => resolve(factory, ctx, args) + suffix;
	suffixes.set(wrapper, { factory, suffix });
	return wrapper;
}

/** What `topicSuffix` made this function from. @param {Function} factory */
export function topicBase(factory) { return suffixes.get(factory); }

// Inspect only the uncommon case where a result looks like a coercion.
// Never evaluate application source, rerun a callback or invoke a getter.
function describe(factory) {
	if (expressions.has(factory)) return expressions.get(factory);
	let parts = null;
	try {
		const { parseExpression } = requireParser('@babel/parser');
		const source = Function.prototype.toString.call(factory);
		let fn;
		try {
			fn = parseExpression(source);
		} catch {
			// Function#toString omits the enclosing object for method syntax.
			const object = parseExpression('({' + source + '})');
			if (object.properties?.length === 1) fn = object.properties[0];
		}
		let body = fn.body;
		if (body.type === 'BlockStatement') {
			body = body.body.length === 1 && body.body[0].type === 'ReturnStatement' && body.body[0].argument;
		}
		if (body) parts = describeBody(fn.params, body);
	} catch { /* Native, bound and unrecognized functions stay opaque. */ }
	expressions.set(factory, parts);
	return parts;
}

function describeBody(params, body) {
	const inputs = new Map();
	for (const [index, param] of params.entries()) {
		if (param.type === 'Identifier') inputs.set(param.name, { index, fields: [] });
		else if (param.type === 'AssignmentPattern' && param.left.type === 'Identifier') {
			inputs.set(param.left.name, { index, fields: [], defaulted: true });
		}
		else if (param.type === 'ObjectPattern') {
			for (const p of param.properties) {
				if (p.type !== 'ObjectProperty' || p.computed || p.key.type !== 'Identifier' || p.value.type !== 'Identifier') continue;
				inputs.set(p.value.name, { index, fields: [p.key.name] });
			}
		}
	}
	function part(node) {
		if (node.type === 'StringLiteral') return node.value;
		// Minifiers can use backticks for an ordinary string literal.
		if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
		const fields = [];
		while (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
			if (node.computed && node.property.type === 'StringLiteral') fields.push(node.property.value);
			else if (!node.computed && node.property.type === 'Identifier') fields.push(node.property.name);
			else return null;
			node = node.object;
		}
		const input = node.type === 'Identifier' && inputs.get(node.name);
		return input ? { ...input, fields: input.fields.concat(fields.reverse()) } : null;
	}
	if (body.type === 'TaggedTemplateExpression') return { tag: body.quasi.expressions.map(part) };
	if (body.type === 'TemplateLiteral') {
		const parts = [body.quasis[0].value.cooked];
		for (const [i, expression] of body.expressions.entries()) parts.push(part(expression), body.quasis[i + 1].value.cooked);
		return parts;
	}
	const parts = [];
	while (body.type === 'BinaryExpression' && body.operator === '+') {
		parts.push(part(body.right));
		body = body.left;
	}
	parts.push(part(body));
	return parts.reverse();
}

const unknown = Symbol('unknown');
function read(value, fields) {
	for (const field of fields) {
		if (value == null) return undefined;
		if (types.isProxy(value)) return unknown;
		const own = Object.getOwnPropertyDescriptor(value, field);
		if (!own) return field in Object(value) ? unknown : undefined;
		if (!('value' in own)) return unknown;
		value = own.value;
	}
	return value;
}

export function taggedContextField(factory, index) {
	return describe(factory)?.tag?.[index]?.index === 0;
}

const marker = /(^|[^\w$])(?:undefined|null|NaN)(?=[^\w$]|$)|\[object Object\]/;
export function topicInput(factory, ctx, args, result) {
	if (suffixes.has(factory)) return 'valid';
	const parts = describe(factory);
	if (!Array.isArray(parts)) return 'unknown';
	// Match from the two fixed endpoints. Never search for an argument in
	// the interior: an unrelated argument could match a conversion error.
	let start = 0, end = result.length;
	let left = 0, right = parts.length - 1;
	let reverse = false;
	while (left <= right) {
		const part = parts[reverse ? right : left];
		let text = part;
		if (part !== null && typeof part !== 'string') {
			const input = part.index ? args[part.index - 1] : ctx;
			const value = part.defaulted && input === undefined ? unknown : read(input, part.fields);
			if (value == null) return part.index ? 'client' : String(value);
			if (value === ctx) return 'object';
			if (typeof value === 'number' && Number.isNaN(value)) return part.index ? 'client' : 'NaN';
			if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
				text = String(value);
				if (part.index && /^(undefined|NaN)$/.test(text.trim())) return 'client';
				if (text.includes('[object Object]')) return part.index ? 'client' : 'object';
			} else text = null;
		} else if (text !== null && marker.test(text)) {
			// A minifier can fold an invalid conversion into a string literal.
			// Only direct input spans or the explicit tag establish provenance.
			text = null;
		}
		if (text === null || text.length > end - start || !(reverse ? result.endsWith(text, end) : result.startsWith(text, start))) {
			if (reverse) break;
			reverse = true;
		} else if (reverse) {
			end -= text.length;
			right--;
		} else {
			start += text.length;
			left++;
		}
	}
	// The first unverified expression starts a new span, even where an
	// adjacent verified string did not end in a separator.
	if (result.includes('[object Object]')) return 'unknown';
	return marker.test(result.slice(start, end)) ? 'unknown' : 'valid';
}
