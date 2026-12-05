// @ts-check
import { parse } from '@babel/parser';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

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

/** @param {string} source @param {string} filename */
function parseModule(source, filename) {
	try {
		return parse(source, {
			sourceType: 'module',
			plugins: filename.endsWith('.ts') ? ['typescript'] : [],
			attachComment: false
		}).program.body;
	} catch {
		// Vite reports syntax errors. Avoid a false missing-handler warning.
		return null;
	}
}

/** @param {any} node @returns {string | undefined} */
function memberName(node) {
	return node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
		? node.property.name
		: undefined;
}

/** @param {import('@babel/types').ImportSpecifier} specifier */
function importedName(specifier) {
	return specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
}

/** @param {string} file @param {string} name */
function exportsRoom(file, name) {
	let body;
	try { body = parseModule(readFileSync(file, 'utf8'), file); } catch { return false; }
	if (!body) return false;
	const live = new Set();
	for (const statement of body) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type' || statement.source.value !== realtimeServer) continue;
		for (const specifier of statement.specifiers) {
			if (specifier.type === 'ImportSpecifier' && specifier.importKind !== 'type' && importedName(specifier) === 'live') {
				live.add(specifier.local.name);
			}
		}
	}
	return body.some(statement => {
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : null;
		if (declaration?.type !== 'VariableDeclaration' || declaration.declare || declaration.kind !== 'const') return false;
		return declaration.declarations.some(({ id, init }) => {
			if (id.type !== 'Identifier' || id.name !== name || init?.type !== 'CallExpression') return false;
			const callee = init.callee;
			const method = memberName(callee);
			return (method === 'room' || method === 'multiplayer') && callee.type === 'MemberExpression' &&
				callee.object.type === 'Identifier' && live.has(callee.object.name);
		});
	});
}

/** @param {any} fn @param {(node: any) => boolean} isHookObject */
function delegatesInit(fn, isHookObject) {
	if (fn.generator || fn.params.length !== 1 || fn.params[0].type !== 'Identifier') return false;
	const context = fn.params[0].name;
	let result = fn.body;
	if (result.type === 'BlockStatement') {
		const statements = result.body;
		const last = statements.at(-1);
		// First run any direct setup calls, then hand the same context to
		// realtime. Branches or local bindings need richer scope analysis.
		if (last?.type !== 'ReturnStatement' || statements.slice(0, -1).some(statement =>
			statement.type !== 'ExpressionStatement' || statement.expression.type !== 'CallExpression'
		)) return false;
		result = last.argument;
	}
	return result?.type === 'CallExpression' && memberName(result.callee) === 'init' &&
		!(result.callee.object.type === 'Identifier' && result.callee.object.name === context) &&
		isHookObject(result.callee.object) && result.arguments.length === 1 &&
		result.arguments[0].type === 'Identifier' && result.arguments[0].name === context;
}

/**
 * Check runtime exports without executing hooks or importing their dependencies.
 * null means the host compiler must decide (unsupported syntax or a star export).
 * @param {string} source
 * @param {string} filename
 * @param {{ verified: boolean, parsed: boolean }} [arming]
 * @param {string[]} [liveFiles]
 * @returns {Set<string> | null}
 */
export function _runtimeExports(source, filename, arming = { verified: false, parsed: false }, liveFiles = []) {
	const body = parseModule(source, filename);
	if (!body) return null;
	arming.parsed = true;
	const typeBindings = new Set();
	const valueBindings = new Set();
	const factories = new Set();
	const pushHooks = new Set();
	const roomImports = new Map();
	const declarations = [];
	const functions = [];
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration') {
			for (const specifier of statement.specifiers) {
				const typeOnly = statement.importKind === 'type' || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type');
				(typeOnly ? typeBindings : valueBindings).add(specifier.local.name);
				if (typeOnly || specifier.type !== 'ImportSpecifier') continue;
				const name = importedName(specifier);
				const spec = statement.source.value;
				if (spec === realtimeServer) {
					if (name === 'realtime') factories.add(specifier.local.name);
					if (name === 'pushHooks') pushHooks.add(specifier.local.name);
				} else if (spec.startsWith('./') || spec.startsWith('../')) {
					const path = resolve(dirname(filename), spec);
					// Limit static inspection to local modules already discovered as
					// server live files. Do not try to evaluate aliases or re-exports.
					const candidates = path.endsWith('.js') ? [path, path.slice(0, -3) + '.ts'] : [path];
					const file = candidates.find(candidate => liveFiles.includes(candidate));
					if (file) roomImports.set(specifier.local.name, { file, name });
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
				if (!typeOnly && declaration.kind === 'const') declarations.push(binding);
			}
		} else if ('id' in declaration) {
			collectBindings(declaration.id, names);
			if (!typeOnly && declaration.type === 'FunctionDeclaration' && declaration.id) functions.push(declaration);
		}
	}
	const isFactory = node => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && factories.has(node.callee.name);
	const rooms = new Map();
	const isRoomHooks = node => {
		if (memberName(node) !== 'hooks' || node.object.type !== 'Identifier') return false;
		const ref = node.object.name;
		const imported = roomImports.get(ref);
		if (!imported) return false;
		if (!rooms.has(ref)) rooms.set(ref, exportsRoom(imported.file, imported.name));
		return rooms.get(ref);
	};
	const hookObjects = new Set(declarations.filter(binding => binding.id.type === 'Identifier' && (isFactory(binding.init) || isRoomHooks(binding.init))).map(binding => binding.id.name));
	const isHookObject = node => isFactory(node) || isRoomHooks(node) || node?.type === 'Identifier' && hookObjects.has(node.name);
	const known = new Map();
	for (const fn of functions) {
		if (delegatesInit(fn, isHookObject)) known.set(fn.id.name, 'init');
	}
	for (const { id, init } of declarations) {
		if (id.type === 'ObjectPattern' && isHookObject(init)) {
			for (const property of id.properties) {
				if (property.type === 'ObjectProperty' && !property.computed && property.key.type === 'Identifier' && property.value.type === 'Identifier') {
					known.set(property.value.name, property.key.name);
				}
			}
		} else if (id.type === 'Identifier' && init) {
			const hook = memberName(init);
			if (hook) {
				const pushOpen = hook === 'open' && init.object.type === 'Identifier' && pushHooks.has(init.object.name);
				if (isHookObject(init.object) || pushOpen) known.set(id.name, hook);
			} else if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && delegatesInit(init, isHookObject)) {
				known.set(id.name, 'init');
			}
		}
	}
	const noteArming = (name, local) => {
		if (armingHooks.has(name) && known.get(local) === name) arming.verified = true;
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
