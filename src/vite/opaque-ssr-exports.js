// @ts-check
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import { _unwrapTypedExpression } from './extract-options.js';
import { _bindingNames, _isPackageImport, _references } from './references.js';

const SERVER = 'svelte-realtime/server';

/** Members of `live` whose result no client can call. */
const NOT_CALLABLE = new Set([
	'access', 'configurePush', 'configureRevocation', 'cron', 'effect', 'forget', 'lock', 'metrics', 'middleware',
	'notify', 'perfBudget', 'publishRateWarning', 'push', 'rateLimits', 'revoke', 'silentTopicWarning', 'topic',
	'webhook', 'webhooks'
]);

/**
 * @typedef {{ node?: any, local?: string, from?: string, name?: string }} Ref
 * @typedef {{
 *   path: string,
 *   bindings: Map<string, any[]>,
 *   imports: Map<string, { from: string, name: string }>,
 *   live: Set<string>,
 *   spaces: Set<string>, names of `import * as` from the server module, also in `live`
 *   exports: Map<string, Ref>,
 *   stars: string[]
 * }} Module
 */

/** Values a destructuring pattern falls back to. @param {any} pattern @returns {any[]} */
function defaults(pattern) {
	if (pattern?.type === 'AssignmentPattern') return [pattern.right, ...defaults(pattern.left)];
	if (pattern?.type === 'ObjectPattern') return pattern.properties.flatMap((/** @type {any} */ item) => defaults(item.value));
	if (pattern?.type === 'ArrayPattern') return pattern.elements.flatMap(defaults);
	return [];
}

/**
 * @param {string} path
 * @param {string} text
 * @returns {Module | null} null for a file that does not parse
 */
function readModule(path, text) {
	let body;
	try {
		body = parse(text, { sourceType: 'module', plugins: ['typescript', 'decorators-legacy'] }).program.body;
	} catch {
		return null;
	}
	/** @type {Module} */
	const mod = { path, bindings: new Map(), imports: new Map(), live: new Set(), spaces: new Set(), exports: new Map(), stars: [] };
	/** @param {any} pattern @param {any} value */
	const bind = (pattern, value) => {
		const names = new Set();
		_bindingNames(pattern, names);
		for (const name of names) mod.bindings.set(name, [...mod.bindings.get(name) ?? [], value, ...defaults(pattern)]);
	};
	/** A name can get its value after its declaration, also inside a block. @param {any} node */
	const assigned = (node) => {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'AssignmentExpression') {
			let target = _unwrapTypedExpression(node.left);
			while (target?.type === 'MemberExpression') target = _unwrapTypedExpression(target.object);
			bind(target, node.right);
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) value.forEach(assigned);
			else if (value && typeof value === 'object') assigned(value);
		}
	};
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration') {
			if (statement.importKind === 'type') continue;
			const from = statement.source.value;
			for (const spec of statement.specifiers) {
				if (spec.importKind === 'type') continue;
				const name = spec.type === 'ImportSpecifier' ? spec.imported.name ?? spec.imported.value
					: spec.type === 'ImportDefaultSpecifier' ? 'default' : '*';
				if (from === SERVER && (name === 'live' || name === '*')) {
					mod.live.add(spec.local.name);
					if (name === '*') mod.spaces.add(spec.local.name);
				} else mod.imports.set(spec.local.name, { from, name });
			}
			continue;
		}
		if (statement.type === 'ExportAllDeclaration') {
			if (statement.exportKind !== 'type') mod.stars.push(statement.source.value);
			continue;
		}
		const exported = statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type';
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		const names = new Set();
		if (declaration?.type === 'VariableDeclaration') {
			for (const item of declaration.declarations) {
				bind(item.id, item.init);
				_bindingNames(item.id, names);
			}
		} else if (declaration?.type === 'FunctionDeclaration' || declaration?.type === 'ClassDeclaration') {
			bind(declaration.id, declaration);
			_bindingNames(declaration.id, names);
		} else if (statement.type === 'ExportDefaultDeclaration') {
			mod.exports.set('default', { node: statement.declaration });
		}
		assigned(statement);
		if (!exported) continue;
		for (const name of names) mod.exports.set(name, { local: name });
		for (const spec of statement.specifiers) {
			if (spec.exportKind === 'type') continue;
			const name = spec.exported.name ?? spec.exported.value;
			const local = spec.type === 'ExportNamespaceSpecifier' ? '*' : spec.local?.name ?? spec.local?.value;
			mod.exports.set(name, statement.source ? { from: statement.source.value, name: local } : { local });
		}
	}
	return mod;
}

/**
 * Find exports that can hold a live function the generated server module has
 * no stub for. A server import must not get the raw value: calling it there
 * would skip middleware and the file guard. A value counts when what it is made
 * of reaches `live`, through local names and local files. A call into a package
 * counts only when it is handed something that does.
 * @param {string} source
 * @param {string} file
 * @param {(from: string, importer: string) => Promise<string | null>} resolve
 * @returns {Promise<Map<string, boolean>>}
 */
export async function _opaqueSsrExports(source, file, resolve) {
	/** @type {Map<string, Module | null>} */
	const modules = new Map();
	/** Places that were searched to the end and reach nothing. */
	const clean = new Set();
	const root = readModule(file, source);
	if (!root) return new Map([['<module>', true]]);
	modules.set(file, root);

	/**
	 * With `inside`, everything the value mentions counts, function bodies too:
	 * something calls it. Without, a function is only a function.
	 * @typedef {{ seen: Set<string>, inside: boolean }} Search
	 */

	/** @param {string} from @param {Module} mod @returns {Promise<Module | boolean>} true when nobody can tell */
	const follow = async (from, mod) => {
		let target = null;
		try { target = await resolve(from, mod.path); } catch {}
		if (!target) return !_isPackageImport(from);
		if (/[\\/]node_modules[\\/]/.test(target) || !/\.[cm]?[jt]s$/.test(target)) return false;
		if (!modules.has(target)) {
			let read = null;
			try { read = readModule(target, readFileSync(target, 'utf8')); } catch {}
			modules.set(target, read);
		}
		return modules.get(target) ?? true;
	};

	/** @param {Module} mod @param {Ref} ref @param {Search} search @returns {Promise<boolean>} */
	const refers = async (mod, ref, search) => {
		if (ref.local) return named(mod, ref.local, search);
		if (!ref.from) return holds(mod, ref.node, search);
		if (ref.from === SERVER) return search.inside && (ref.name === 'live' || ref.name === '*');
		const target = await follow(ref.from, mod);
		return typeof target === 'boolean' ? target : exported(target, /** @type {string} */ (ref.name), search);
	};

	/** @param {Module} mod @param {string} name @param {Search} search @returns {Promise<boolean>} */
	const exported = async (mod, name, search) => {
		const key = `export\0${search.inside}\0${mod.path}\0${name}`;
		if (search.seen.has(key) || clean.has(key)) return false;
		search.seen.add(key);
		const own = mod.exports.get(name);
		if (own) return refers(mod, own, search);
		if (name === '*') for (const ref of mod.exports.values()) if (await refers(mod, ref, search)) return true;
		if (name !== 'default') for (const from of mod.stars) if (await refers(mod, { from, name }, search)) return true;
		return false;
	};

	/** @param {Module} mod @param {string} name @param {Search} search @returns {Promise<boolean>} */
	const named = async (mod, name, search) => {
		if (mod.live.has(name)) return search.inside;
		const key = `name\0${search.inside}\0${mod.path}\0${name}`;
		if (search.seen.has(key) || clean.has(key)) return false;
		search.seen.add(key);
		const from = mod.imports.get(name);
		if (from) return refers(mod, from, search);
		for (const value of mod.bindings.get(name) ?? []) if (await holds(mod, value, search)) return true;
		return false;
	};

	/**
	 * Whether this is a member of `live` whose result no client can call, or a
	 * call of one. What such a call is handed runs on the server only.
	 * @param {Module} mod @param {any} part @returns {boolean}
	 */
	const serverOnly = (mod, part) => {
		const node = _unwrapTypedExpression(part);
		if (node?.type === 'CallExpression' || node?.type === 'OptionalCallExpression') return serverOnly(mod, node.callee);
		if (node?.type !== 'MemberExpression' && node?.type !== 'OptionalMemberExpression') return false;
		const key = node.computed ? node.property.value : node.property.name;
		const object = _unwrapTypedExpression(node.object);
		if (object?.type === 'Identifier') {
			if (mod.spaces.has(object.name)) return key !== undefined && key !== 'live';
			return mod.live.has(object.name) && NOT_CALLABLE.has(key);
		}
		if (object?.type === 'MemberExpression' && mod.spaces.has(object.object.name) && object.property.name === 'live') return NOT_CALLABLE.has(key);
		return serverOnly(mod, object);
	};

	/** @param {Module} mod @param {any} node @param {Search} search @returns {Promise<boolean>} */
	const mentions = async (mod, node, search) => {
		const inside = { seen: search.seen, inside: true };
		const names = new Set();
		/** @type {any[]} */
		const loads = [];
		_references(node, names, new Set(), (part) => {
			if (part.type === 'ImportExpression' || (part.type === 'CallExpression' && part.callee.type === 'Import')) {
				loads.push(part.source ?? part.arguments[0]);
				return true;
			}
			return serverOnly(mod, part);
		});
		for (const from of loads) {
			if (from?.type !== 'StringLiteral' || await refers(mod, { from: from.value, name: '*' }, inside)) return true;
		}
		for (const name of names) if (await named(mod, name, inside)) return true;
		return false;
	};

	/** @param {Module} mod @param {any} node @param {Search} search @returns {Promise<boolean>} */
	const holds = async (mod, node, search) => {
		const value = _unwrapTypedExpression(node);
		if (!value) return false;
		if (search.inside) return mentions(mod, value, search);
		/** @param {any[]} parts */
		const any = async (parts) => {
			for (const part of parts) if (part && await holds(mod, part, search)) return true;
			return false;
		};
		switch (value.type) {
			case 'Identifier': return named(mod, value.name, search);
			case 'ObjectExpression': return any(value.properties.map((/** @type {any} */ item) => item.type === 'SpreadElement' ? item.argument : item.value));
			case 'ArrayExpression': return any(value.elements.map((/** @type {any} */ item) => item?.type === 'SpreadElement' ? item.argument : item));
			case 'ConditionalExpression': return any([value.consequent, value.alternate]);
			case 'LogicalExpression': return any([value.left, value.right]);
			case 'SequenceExpression': return any(value.expressions.slice(-1));
			case 'AssignmentExpression': return any([value.right]);
			case 'AwaitExpression': return any([value.argument]);
			case 'MemberExpression':
			case 'OptionalMemberExpression': {
				const object = _unwrapTypedExpression(value.object);
				const values = object?.type === 'Identifier' ? mod.bindings.get(object.name) : [object];
				const holder = values?.length === 1 ? _unwrapTypedExpression(values[0]) : null;
				if (holder?.type === 'ObjectExpression' && !holder.properties.some((/** @type {any} */ item) => item.type === 'SpreadElement' || item.computed)) {
					const key = value.computed ? value.property.value : value.property.name;
					const property = holder.properties.findLast((/** @type {any} */ item) => (item.key.name ?? item.key.value) === key);
					if (property) return any([property.value]);
				}
				return any([object]);
			}
			case 'UnaryExpression':
			case 'BinaryExpression':
			case 'UpdateExpression': return false;
		}
		if (/Literal$|Function|Method|Class/.test(value.type)) return false;
		return mentions(mod, value, search);
	};

	/** @type {Map<string, boolean>} */
	const found = new Map();
	/** @param {string} label @param {Ref} ref */
	const check = async (label, ref) => {
		const search = { seen: new Set(), inside: false };
		const reaches = await refers(root, ref, search);
		if (!reaches) for (const key of search.seen) clean.add(key);
		found.set(label, reaches);
	};
	for (const [name, ref] of root.exports) if (name !== 'default') await check(name, ref);
	/** @type {Set<string>} */
	const opened = new Set();
	/** @param {Module} mod */
	const star = async (mod) => {
		for (const from of mod.stars) {
			if (from === SERVER) continue;
			const target = await follow(from, mod);
			if (typeof target === 'boolean') {
				if (target) found.set(`export * from ${from}`, true);
				continue;
			}
			if (opened.has(target.path)) continue;
			opened.add(target.path);
			for (const name of target.exports.keys()) if (name !== 'default' && !found.has(name)) {
				const search = { seen: new Set(), inside: false };
				const reaches = await exported(target, name, search);
				if (!reaches) for (const key of search.seen) clean.add(key);
				found.set(name, reaches);
			}
			await star(target);
		}
	};
	await star(root);
	return found;
}
