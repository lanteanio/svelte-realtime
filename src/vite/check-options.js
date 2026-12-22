// @ts-check
import { parse } from '@babel/parser';
import { DECLARATIONS, optionProblem } from '../shared/declaration-options.js';

/** The expression inside `as`, `satisfies`, `!` and `<T>`. @param {any} node @returns {any} */
const bare = node => /^TS(?:As|Satisfies|NonNull|TypeAssertion)/.test(node?.type) ? bare(node.expression) : node;
/** @param {any} node */
const isUndefined = node => (node.type === 'Identifier' && node.name === 'undefined') || (node.type === 'UnaryExpression' && node.operator === 'void');

/** The name of a called declaration, such as `live.webhooks.outbound`. @param {any} callee @param {Map<string, string>} imported @returns {string | undefined} */
function declarationName(callee, imported) {
	if (callee.type === 'Identifier') return imported.get(callee.name);
	if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return;
	const owner = declarationName(callee.object, imported);
	return owner && owner + '.' + callee.property.name;
}

/**
 * Stop a build at a declaration whose options contain a protective name it
 * would ignore, where the module itself would throw when it is loaded. Only
 * option objects written into the call are read, and only outside functions.
 * @param {string} source
 * @param {string} filename
 * @param {string} label The file as the message names it.
 */
export function _checkDeclarationOptions(source, filename, label) {
	let body;
	try {
		body = parse(source, {
			sourceType: 'module', attachComment: false,
			plugins: filename.endsWith('.ts') ? ['typescript', 'decorators-legacy', 'decoratorAutoAccessors'] : ['decorators-legacy', 'decoratorAutoAccessors']
		}).program.body;
	} catch {
		// Vite reports syntax errors. Other syntax is checked when the module loads.
		return;
	}
	/** @type {Map<string, string>} */
	const imported = new Map();
	for (const statement of body) {
		if (statement.type !== 'ImportDeclaration' || !/^svelte-realtime(?:\/server)?$/.test(statement.source.value)) continue;
		for (const specifier of statement.specifiers) {
			if (specifier.type !== 'ImportSpecifier') continue;
			imported.set(specifier.local.name, specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value);
		}
	}
	if (!imported.size) return;
	/** @param {any} node */
	const visit = (node) => {
		if (Array.isArray(node)) { node.forEach(visit); return; }
		if (!node?.type || /Function|ObjectMethod|ClassMethod|ClassPrivateMethod/.test(node.type)) return;
		if (node.type === 'CallExpression') {
			const kind = declarationName(node.callee, imported);
			if (kind && Object.hasOwn(DECLARATIONS, kind)) {
				const candidates = kind === 'guard' ? node.arguments : [node.arguments[DECLARATIONS[kind].at]];
				for (const options of candidates.map(bare)) for (const property of options?.type === 'ObjectExpression' ? options.properties : []) {
					if (property.type === 'SpreadElement' || property.computed || (property.type === 'ObjectProperty' && isUndefined(bare(property.value)))) continue;
					const problem = optionProblem(kind, String(property.key.name ?? property.key.value));
					if (problem?.fatal) throw new Error('[svelte-realtime] ' + problem.message + '\n  in ' + label + (property.loc ? ':' + property.loc.start.line : ''));
				}
			}
		}
		for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value);
	};
	visit(body);
}
