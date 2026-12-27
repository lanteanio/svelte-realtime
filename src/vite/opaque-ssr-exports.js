// @ts-check
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import { _unwrapTypedExpression } from './extract-options.js';

/**
 * Find exports whose runtime value could be a live endpoint even though the
 * generated server module has no stub for them. A server import must not get
 * the raw value: calling it there would skip middleware and the file guard.
 * @param {string} source
 * @param {string} file
 * @param {(from: string, importer: string) => Promise<string | null>} resolve
 */
export async function _opaqueSsrExports(source, file, resolve) {
	/** @type {Map<string, Map<string, boolean>>} */
	const cache = new Map();
	const active = new Set();
	/** @param {string} path @param {string} text @returns {Promise<Map<string, boolean>>} */
	const inspect = async (path, text) => {
		if (cache.has(path)) return /** @type {Map<string, boolean>} */ (cache.get(path));
		if (active.has(path)) return new Map();
		active.add(path);
		let body;
		try {
			body = parse(text, { sourceType: 'module', plugins: ['typescript', 'decorators-legacy'] }).program.body;
		} catch {
			active.delete(path);
			return new Map([['<module>', true]]);
		}
		/** @type {Map<string, any>} */
		const bindings = new Map();
		/** @type {Map<string, { from: string, name: string }>} */
		const imports = new Map();
		const liveNames = new Set();
		/** @param {any} pattern @param {(name: string) => void} add */
		const namesIn = (pattern, add) => {
			if (pattern?.type === 'Identifier') add(pattern.name);
			else if (pattern?.type === 'AssignmentPattern' || pattern?.type === 'RestElement') namesIn(pattern.left ?? pattern.argument, add);
			else if (pattern?.type === 'ObjectPattern') for (const item of pattern.properties) namesIn(item.value ?? item.argument, add);
			else if (pattern?.type === 'ArrayPattern') for (const item of pattern.elements) namesIn(item, add);
		};
		for (const statement of body) {
			if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
				for (const spec of statement.specifiers) {
					if (spec.importKind === 'type') continue;
					const name = spec.type === 'ImportSpecifier' ? spec.imported.name ?? spec.imported.value : spec.type === 'ImportDefaultSpecifier' ? 'default' : '*';
					imports.set(spec.local.name, { from: statement.source.value, name });
					if (statement.source.value === 'svelte-realtime/server' && name === 'live') liveNames.add(spec.local.name);
				}
				continue;
			}
			const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type === 'VariableDeclaration') for (const item of declaration.declarations) {
				if (declaration.kind === 'const') namesIn(item.id, name => bindings.set(name, item.init));
				else namesIn(item.id, name => bindings.set(name, null));
			} else if (declaration?.type === 'FunctionDeclaration' || declaration?.type === 'ClassDeclaration') {
				if (declaration.id) bindings.set(declaration.id.name, declaration);
			}
		}
		/** @param {string} from @param {string} name */
		const imported = async (from, name) => {
			if (from === 'svelte-realtime/server') return false;
			let target;
			try { target = await resolve(from, path); } catch { return true; }
			if (!target) return true;
			let values;
			try { values = await inspect(target, readFileSync(target, 'utf8')); } catch { return true; }
			return name === '*' ? [...values.values()].some(Boolean) : values.get(name) ?? true;
		};
		/** @param {string} name */
		const builtin = name => !bindings.has(name) && !imports.has(name);
		/** @param {any} node @param {Set<string>} [seen] @returns {Promise<boolean>} */
		const risky = async (node, seen = new Set()) => {
			const value = _unwrapTypedExpression(node);
			if (!value) return true;
			if (value.type === 'Identifier') {
				if (liveNames.has(value.name)) return false;
				if (seen.has(value.name)) return true;
				seen.add(value.name);
				if (bindings.has(value.name)) return risky(bindings.get(value.name), seen);
				const ref = imports.get(value.name);
				return ref ? imported(ref.from, ref.name) : !['undefined', 'NaN', 'Infinity'].includes(value.name);
			}
			if (/^(?:String|Numeric|Boolean|Null|BigInt|RegExp)Literal$/.test(value.type) || value.type === 'TemplateLiteral'
				|| /Function|Method|Class/.test(value.type)) return false;
			if (value.type === 'ObjectExpression') {
				for (const item of value.properties) if (item.type === 'SpreadElement' ? await risky(item.argument, new Set(seen)) : item.type === 'ObjectProperty' && await risky(item.value, new Set(seen))) return true;
				return false;
			}
			if (value.type === 'ArrayExpression') {
				for (const item of value.elements) if (item && await risky(item.type === 'SpreadElement' ? item.argument : item, new Set(seen))) return true;
				return false;
			}
			if (value.type === 'ConditionalExpression') return await risky(value.consequent, new Set(seen)) || await risky(value.alternate, new Set(seen));
			if (value.type === 'LogicalExpression') return await risky(value.left, new Set(seen)) || await risky(value.right, new Set(seen));
			if (value.type === 'MemberExpression' || value.type === 'OptionalMemberExpression') {
				const object = _unwrapTypedExpression(value.object);
				if (object.type === 'Identifier' && builtin(object.name) && ['Math', 'JSON', 'Number', 'String', 'Boolean'].includes(object.name)) return false;
				const holder = object.type === 'Identifier' ? _unwrapTypedExpression(bindings.get(object.name)) : object;
				if (holder?.type !== 'ObjectExpression') return true;
				const key = value.computed ? value.property.value : value.property.name;
				const property = holder.properties.findLast(item => (item.key?.name ?? item.key?.value) === key);
				return property?.type === 'ObjectProperty' ? risky(property.value, seen) : true;
			}
			if (value.type === 'CallExpression' || value.type === 'OptionalCallExpression') {
				const callee = _unwrapTypedExpression(value.callee);
				if (callee.type === 'Identifier' && liveNames.has(callee.name)) return true;
				if ((callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') && callee.object?.type === 'Identifier' && liveNames.has(callee.object.name)) {
					return !['cron', 'effect', 'webhook'].includes(callee.property?.name ?? callee.property?.value);
				}
				if (callee.type === 'Identifier' && builtin(callee.name) && ['Number', 'String', 'Boolean'].includes(callee.name)) return false;
				if (callee.type === 'MemberExpression' && callee.object?.type === 'Identifier'
					&& builtin(callee.object.name) && ['Math', 'JSON', 'Number', 'String', 'Boolean'].includes(callee.object.name)) return false;
				if (callee.type === 'MemberExpression' && callee.object?.name === 'Object' && builtin('Object')
					&& ['freeze', 'seal', 'preventExtensions', 'assign'].includes(callee.property?.name)) {
					for (const arg of value.arguments) if (await risky(arg, new Set(seen))) return true;
					return false;
				}
				return true;
			}
			if (value.type === 'NewExpression') {
				if (value.callee.type === 'Identifier' && builtin(value.callee.name) && ['Date', 'URL', 'RegExp', 'Error'].includes(value.callee.name)) return false;
				if (value.callee.type === 'Identifier' && builtin(value.callee.name) && ['Map', 'Set'].includes(value.callee.name)) {
					for (const arg of value.arguments) if (await risky(arg, new Set(seen))) return true;
					return false;
				}
				return true;
			}
			if (value.type === 'UnaryExpression' || value.type === 'BinaryExpression' || value.type === 'UpdateExpression') return false;
			return true;
		};
		/** @type {Map<string, boolean>} */
		const exports = new Map();
		/** @type {string[]} */
		const stars = [];
		for (const statement of body) {
			if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') { stars.push(statement.source.value); continue; }
			if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
			if (statement.declaration?.type === 'VariableDeclaration') for (const item of statement.declaration.declarations) {
				const bad = await risky(item.init);
				namesIn(item.id, name => exports.set(name, bad));
			} else if (statement.declaration?.id) exports.set(statement.declaration.id.name, false);
			for (const spec of statement.specifiers) {
				if (spec.exportKind === 'type') continue;
				const name = spec.exported.name ?? spec.exported.value;
				if (statement.source) exports.set(name, await imported(statement.source.value, spec.local?.name ?? spec.local?.value ?? '*'));
				else exports.set(name, await risky({ type: 'Identifier', name: spec.local?.name ?? spec.local?.value }));
			}
		}
		for (const from of stars) {
			let target;
			try { target = await resolve(from, path); } catch { target = null; }
			if (!target) { exports.set(`export * from ${from}`, true); continue; }
			try {
				for (const [name, bad] of await inspect(target, readFileSync(target, 'utf8'))) if (name !== 'default' && !exports.has(name)) exports.set(name, bad);
			} catch { exports.set(`export * from ${from}`, true); }
		}
		active.delete(path);
		cache.set(path, exports);
		return exports;
	};
	return inspect(file, source);
}
