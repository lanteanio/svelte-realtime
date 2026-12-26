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
			plugins: ['decorators-legacy', 'decoratorAutoAccessors', ...(filename.endsWith('.ts') ? /** @type {const} */ (['typescript']) : [])],
			attachComment: false
		}).program.body;
	} catch {
		// Vite reports syntax errors. Avoid a false missing-handler warning.
		return null;
	}
}

/**
 * Whether a module exports a value under `name`, in whatever form the export
 * is written. A star export does not count, because its names are unknown here.
 * null when the source needs another parser, for syntax only Vite knows.
 * @param {string} source @param {string} filename @param {string} name
 */
export function _exportsName(source, filename, name) {
	if (!source.includes(name)) return false;
	const body = parseModule(source, filename);
	return body && body.some(statement => {
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') return false;
		const declaration = /** @type {any} */ (statement.declaration);
		const names = new Set();
		if (declaration?.type === 'VariableDeclaration') {
			for (const { id } of declaration.declarations) collectBindings(id, names);
		} else if (declaration) collectBindings(declaration.id, names);
		return names.has(name) || statement.specifiers.some(specifier => {
			if (specifier.type === 'ExportSpecifier' && specifier.exportKind === 'type') return false;
			const { exported } = specifier;
			return (exported.type === 'StringLiteral' ? exported.value : exported.name) === name;
		});
	});
}

/** @param {any} node @returns {string | undefined} */
function memberName(node) {
	return node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
		? node.property.name
		: undefined;
}

/** @param {{ imported: { type: 'Identifier', name: string } | { type: 'StringLiteral', value: string } }} specifier */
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

/**
 * Whether src/hooks.server exports an init that `_holdInit` finds.
 * @param {string} root
 */
export function _hasServerInit(root) {
	for (const name of ['hooks.server.js', 'hooks.server.ts', 'hooks.server/index.js', 'hooks.server/index.ts']) {
		const file = resolve(root, 'src', name);
		let code;
		try { code = readFileSync(file, 'utf8'); } catch { continue; }
		return _holdInit(code, file, false, '__holdForServerInit') !== null;
	}
	return false;
}

/**
 * Let the server know when the exported init hook has ended (see __holdForInit
 * and __holdForServerInit in src/server/lazy.js).
 * @param {string} code
 * @param {string} file
 * @param {boolean} [development]
 * @param {string} [helper]
 * @returns {string | null} null when the file does not name such an export
 */
export function _holdInit(code, file, development = false, helper = '__holdForInit') {
	const body = parseModule(code, file);
	if (!body || code.includes(helper)) return null;
	const tail = development ? ', true)' : ')';
	/** @type {any[]} */
	const declarations = body.map(statement => (statement.type === 'ExportNamedDeclaration' && statement.declaration) || statement);
	let local, source;
	/** @type {any} */
	let passed;
	for (const statement of body) {
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
		const names = new Set();
		if (statement.declaration?.type === 'FunctionDeclaration') collectBindings(statement.declaration.id, names);
		else if (statement.declaration?.type === 'VariableDeclaration') for (const { id } of statement.declaration.declarations) collectBindings(id, names);
		if (names.has('init')) local = 'init';
		for (const specifier of statement.specifiers) {
			if (specifier.type === 'ExportSpecifier' && (specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value) === 'init') {
				passed = specifier;
				source = statement.source;
				local = specifier.local.name ?? specifier.local.value;
			}
		}
	}
	if (local === undefined) return null;
	const head = `import { ${helper} as $holdForInit } from 'svelte-realtime/server'; `;
	if (source || body.some(statement => statement.type === 'ImportDeclaration' && statement.specifiers.some(({ local: { name } }) => name === local))) {
		// The hook of another file. Its export goes, and the wrapped one takes the name.
		const rest = code.slice(passed.end);
		const comma = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/.*)*,/.exec(rest)?.[0] ?? '';
		const kept = code.slice(0, passed.start) + comma.replace(/,$/, ' ') + rest.slice(comma.length);
		const hook = source ? '$init' : local;
		return head + (source ? `import { ${/^[\w$]+$/.test(local) ? local : JSON.stringify(local)} as $init } from ${JSON.stringify(source.value)}; ` : '') + kept +
			`\nconst $heldInit = $holdForInit(${hook}${tail};\nexport { $heldInit as init };\n`;
	}
	for (const declaration of declarations) {
		if (declaration.type === 'FunctionDeclaration' && declaration.id?.name === local) return head + code + `\n${local} = $holdForInit(${local}${tail};\n`;
		if (declaration.type !== 'VariableDeclaration') continue;
		for (const { id, init } of declaration.declarations) {
			const found = id.type === 'Identifier' ? id.name === local
				: id.type === 'ObjectPattern' && id.properties.some((/** @type {any} */ property) => property.type === 'ObjectProperty' && !property.computed && property.key.name === 'init'
					&& (property.value.type === 'AssignmentPattern' ? property.value.left : property.value).name === local);
			// The wrapped text stays on its lines, so the source map stays right.
			if (found && init) return head + code.slice(0, init.start) + '$holdForInit((' + code.slice(init.start, init.end) + ')' + tail + code.slice(init.end);
		}
	}
	return null;
}

/** Identifier in a single { platform } binding or argument. @param {any} node */
function platformName(node) {
	if (node?.properties?.length !== 1) return;
	const [prop] = node.properties;
	if (prop.type === 'ObjectProperty' && !prop.computed && prop.key.name === 'platform' && prop.value.type === 'Identifier') {
		return prop.value.name;
	}
}

/** @param {any[]} params @param {any[]} args */
function forwardsParameters(params, args) {
	if (args.length !== params.length) return false;
	if (params.length === 1 && params[0].type === 'ObjectPattern' && args[0].type === 'ObjectExpression') {
		const platform = platformName(params[0]);
		return !!platform && platform === platformName(args[0]);
	}
	return params.every((param, index) => param.type === 'Identifier' &&
		args[index].type === 'Identifier' && args[index].name === param.name);
}

/**
 * A plain-looking setup call can reassign a parameter or await an argument.
 * Both init and open must reach Realtime before yielding to the event loop.
 * @param {any} node
 * @returns {boolean}
 */
function interruptsSetup(node) {
	if (!node?.type) return false;
	if (
		node.type === 'AssignmentExpression' ||
		node.type === 'UpdateExpression' ||
		node.type === 'AwaitExpression' ||
		(node.type === 'ForOfStatement' && node.await) ||
		(node.type === 'VariableDeclaration' && node.kind === 'await using')
	) return true;
	return Object.values(node).some(child => Array.isArray(child)
		? child.some(interruptsSetup)
		: interruptsSetup(child));
}

/** @param {any} node */
function hookOwner(node) {
	if (node.type === 'Identifier') return node.name;
	if (memberName(node) === 'hooks') return node.object.name + '.hooks';
	// A destructuring declaration shares one factory call across all bindings.
	return node;
}

/**
 * Collect function-scoped bindings hoisted from nested blocks (such as `var`
 * declarations inside an `if`), stopping at nested function or class scopes.
 * Also records hoisted function declarations separately so one that shadows a
 * parameter name is detected.
 * @param {any} node
 * @param {Set<string>} names
 * @param {Set<string>} hoistedFns
 */
function collectHoisted(node, names, hoistedFns) {
	if (!node || typeof node !== 'object' || !node.type) return;
	if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ClassDeclaration' || node.type === 'ClassExpression' || node.type === 'ObjectMethod' || node.type === 'ClassMethod') return;
	if (node.type === 'FunctionDeclaration') {
		collectBindings(node.id, names);
		collectBindings(node.id, hoistedFns);
		return;
	}
	if (node.type === 'VariableDeclaration' && node.kind === 'var') {
		for (const { id } of node.declarations) collectBindings(id, names);
	}
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const item of value) collectHoisted(item, names, hoistedFns);
		} else if (value && typeof value === 'object') {
			collectHoisted(value, names, hoistedFns);
		}
	}
}

/**
 * Check whether an AST subtree contains a ReturnStatement inside the current
 * function scope (ignoring nested functions and classes).
 * @param {any} node
 * @returns {boolean}
 */
function containsReturn(node) {
	if (!node || typeof node !== 'object' || !node.type) return false;
	if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ClassDeclaration' || node.type === 'ClassExpression' || node.type === 'ObjectMethod' || node.type === 'ClassMethod') return false;
	if (node.type === 'ReturnStatement') return true;
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			if (value.some(containsReturn)) return true;
		} else if (value && typeof value === 'object' && containsReturn(value)) return true;
	}
	return false;
}

/**
 * True when executing `node` unconditionally exits via `throw`.
 * @param {any} node
 * @returns {boolean}
 */
function alwaysThrows(node) {
	if (!node) return false;
	if (node.type === 'ThrowStatement') return true;
	if (node.type === 'BlockStatement') {
		for (const stmt of node.body) {
			if (alwaysThrows(stmt)) return true;
		}
	}
	return false;
}

/**
 * Recognize straight-line delegation only. Track setup bindings so a local
 * with the same name as the hook set cannot verify a different call.
 * @param {any} fn
 * @param {(node: any) => boolean} isHookObject
 * @param {Set<string>} pushHooks
 * @param {Map<string, { name: string, owner: any }>} directHooks
 */
function delegatedHook(fn, isHookObject, pushHooks, directHooks) {
	if (fn.generator || (fn.params.length !== 1 && fn.params.length !== 2)) return;
	const hook = fn.params.length === 1 ? 'init' : 'open';
	const locals = new Set();
	const paramNames = new Set();
	const hoistedFns = new Set();
	collectBindings(fn.id, locals);
	for (const param of fn.params) {
		collectBindings(param, locals);
		collectBindings(param, paramNames);
	}
	const statements = fn.body.type === 'BlockStatement' ? fn.body.body : [{ type: 'ReturnStatement', argument: fn.body }];
	// A later declaration (or hoisted var inside a nested block) can shadow a hook set at the call.
	for (const statement of statements) {
		if (statement.type === 'VariableDeclaration') {
			for (const { id } of statement.declarations) collectBindings(id, locals);
		} else if (statement.id) collectBindings(statement.id, locals);
		collectHoisted(statement, locals, hoistedFns);
	}
	for (const name of paramNames) if (hoistedFns.has(name)) return;
	for (const [i, statement] of statements.entries()) {
		if (statement.type === 'VariableDeclaration' && statement.kind === 'const') {
			if (interruptsSetup(statement)) return;
			for (const { init } of statement.declarations) {
				const context = fn.params.at(-1);
				const fromContext = init?.type === 'Identifier' && init.name === context.name;
				if (!fromContext && init?.type !== 'CallExpression') return;
			}
			continue;
		}
		if (statement.type === 'IfStatement' && !statement.alternate && !interruptsSetup(statement) &&
			!containsReturn(statement.consequent) && alwaysThrows(statement.consequent)) {
			continue;
		}
		const expression = statement.type === 'ExpressionStatement' ? statement.expression
			: statement.type === 'ReturnStatement' && i === statements.length - 1 ? statement.argument : null;
		const call = expression?.type === 'AwaitExpression' ? expression.argument : expression;
		if (call?.type !== 'CallExpression') return;
		if (interruptsSetup(call)) return;
		if (call.callee.type === 'Identifier') {
			const alias = directHooks.get(call.callee.name);
			if (alias?.name === hook) {
				if (locals.has(call.callee.name) || !forwardsParameters(fn.params, call.arguments)) return;
				return { name: hook, owner: alias.owner };
			}
		}
		const target = memberName(call.callee) === hook ? call.callee.object : null;
		const pushOpen = hook === 'open' && target?.type === 'Identifier' && pushHooks.has(target.name);
		if (!target || (!pushOpen && !isHookObject(target))) {
			if (expression.type === 'AwaitExpression') return;
			continue;
		}
		// A parameter or named function can shadow an imported factory,
		// room, pushHooks or the local realtime() result.
		const root = target.callee ?? target.object ?? target;
		if (locals.has(root.name) || !forwardsParameters(fn.params, call.arguments)) return;
		// Once the call has started, later setup may suspend or branch freely.
		return { name: hook, owner: pushOpen ? null : hookOwner(target) };
	}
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
	for (const { id, init } of declarations) {
		if (id.type === 'ObjectPattern' && isHookObject(init)) {
			for (const property of id.properties) {
				if (property.type === 'ObjectProperty' && !property.computed && property.key.type === 'Identifier' && property.value.type === 'Identifier') {
					known.set(property.value.name, { name: property.key.name, owner: hookOwner(init) });
				}
			}
		} else if (id.type === 'Identifier' && init) {
			const hook = memberName(init);
			if (hook) {
				const pushOpen = hook === 'open' && init.object.type === 'Identifier' && pushHooks.has(init.object.name);
				if (isHookObject(init.object) || pushOpen) known.set(id.name, { name: hook, owner: pushOpen ? null : hookOwner(init.object) });
			}
		}
	}
	const directHooks = new Map(known);
	for (const fn of functions) {
		const hook = delegatedHook(fn, isHookObject, pushHooks, directHooks);
		if (hook) known.set(fn.id.name, hook);
	}
	for (const { id, init } of declarations) {
		if (id.type === 'Identifier' && init && (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')) {
			const delegated = delegatedHook(init, isHookObject, pushHooks, directHooks);
			if (delegated) known.set(id.name, delegated);
		}
	}
	const hooks = new Map();
	const noteArming = (name, local) => {
		const hook = known.get(local);
		if (hook?.name === name) hooks.set(name, hook.owner);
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
	const owner = hooks.get('message');
	for (const [name, source] of hooks) {
		if (armingHooks.has(name) && (owner === undefined || source === null || source === owner)) arming.verified = true;
	}
	return unknown ? null : exported;
}
