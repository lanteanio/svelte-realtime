// @ts-check
import { parse } from '@babel/parser';

const armingHooks = new Set(['init', 'open', 'subscribe', 'subscribeBatch']);
const realtimeServer = 'svelte-realtime/server';

/** Collect declared bindings, including nested destructuring patterns.
 * @param {any} node
 * @param {Set<string>} names
 */
function collectBindings(node, names) {
	if (!node) return;
	if (node.type === 'Identifier') names.add(node.name);
	else if (node.type === 'ObjectPattern') {
		for (const property of node.properties) collectBindings(property.type === 'RestElement' ? property.argument : property.value, names);
	} else if (node.type === 'ArrayPattern') {
		for (const element of node.elements) collectBindings(element, names);
	} else if (node.type === 'AssignmentPattern') collectBindings(node.left, names);
	else if (node.type === 'RestElement') collectBindings(node.argument, names);
}

/**
 * Check runtime exports without executing hooks or importing their dependencies.
 * null means the host compiler must decide (unsupported syntax or a star export).
 * @param {string} source
 * @param {string} filename
 * @param {{ verified: boolean, parsed: boolean }} [arming]
 * @returns {Set<string> | null}
 */
export function _runtimeExports(source, filename, arming) {
	let body;
	try {
		body = parse(source, {
			sourceType: 'module',
			plugins: filename.endsWith('.ts') ? ['typescript'] : [],
			attachComment: false
		}).program.body;
	} catch {
		// Vite reports syntax errors. Do not replace them with a false claim
		// that a valid handler is missing when this parser cannot analyze it.
		return null;
	}
	if (arming) arming.parsed = true;
	const typeBindings = new Set();
	const valueBindings = new Set();
	const factories = new Set();
	const pushHooks = new Set();
	const declarations = [];
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration') {
			for (const specifier of statement.specifiers) {
				const typeOnly = statement.importKind === 'type' || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type');
				(typeOnly ? typeBindings : valueBindings).add(specifier.local.name);
				if (statement.source.value === realtimeServer && !typeOnly && specifier.type === 'ImportSpecifier') {
					const name = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
					if (name === 'realtime') factories.add(specifier.local.name);
					if (name === 'pushHooks') pushHooks.add(specifier.local.name);
				}
			}
			continue;
		}
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (!declaration) continue;
		const typeOnly = declaration.declare || declaration.type === 'TSTypeAliasDeclaration' || declaration.type === 'TSInterfaceDeclaration' || declaration.type === 'TSDeclareFunction';
		const names = typeOnly ? typeBindings : valueBindings;
		if (declaration.type === 'VariableDeclaration') {
			for (const binding of declaration.declarations) {
				collectBindings(binding.id, names);
				if (arming && !typeOnly && declaration.kind === 'const') declarations.push(binding);
			}
		} else if ('id' in declaration) collectBindings(declaration.id, names);
	}
	const isFactory = node => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && factories.has(node.callee.name);
	const hookObjects = new Set(declarations.filter(binding => binding.id.type === 'Identifier' && isFactory(binding.init)).map(binding => binding.id.name));
	const known = new Map();
	for (const { id, init } of declarations) {
		if (id.type === 'ObjectPattern' && (isFactory(init) || (init?.type === 'Identifier' && hookObjects.has(init.name)))) {
			for (const property of id.properties) {
				if (property.type === 'ObjectProperty' && !property.computed && property.key.type === 'Identifier' && property.value.type === 'Identifier') {
					known.set(property.value.name, property.key.name);
				}
			}
		} else if (id.type === 'Identifier' && init?.type === 'MemberExpression' && !init.computed && init.property.type === 'Identifier') {
			const direct = isFactory(init.object) || (init.object.type === 'Identifier' && hookObjects.has(init.object.name));
			const pushOpen = init.property.name === 'open' && init.object.type === 'Identifier' && pushHooks.has(init.object.name);
			if (direct || pushOpen) known.set(id.name, init.property.name);
		}
	}
	const noteArming = (name, local) => {
		if (arming && armingHooks.has(name) && known.get(local) === name) arming.verified = true;
	};
	let unknown = false;
	const exported = new Set();
	for (const statement of body) {
		if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') unknown = true;
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
		const declaration = statement.declaration;
		if (declaration && !declaration.declare) {
			const names = new Set();
			if (declaration.type === 'VariableDeclaration') {
				for (const binding of declaration.declarations) collectBindings(binding.id, names);
			} else if ('id' in declaration) collectBindings(declaration.id, names);
			for (const name of names) if (valueBindings.has(name)) {
				exported.add(name);
				noteArming(name, name);
			}
		}
		for (const specifier of statement.specifiers) {
			if (specifier.type !== 'ExportSpecifier' || specifier.exportKind === 'type') continue;
			const name = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value;
			if (statement.source || !typeBindings.has(specifier.local.name) || valueBindings.has(specifier.local.name)) exported.add(name);
			if (!statement.source) noteArming(name, specifier.local.name);
		}
	}
	return unknown ? null : exported;
}
