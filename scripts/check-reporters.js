#!/usr/bin/env node
/**
 * Every error reporter of the application goes through `_report()` in
 * src/server/reporter.js, which neither waits for it nor lets its rejection
 * end the process. A direct call has neither protection. `const report =
 * options.onError` followed by `report(...)` is found as well.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const reporters = new Set(['onError', '__streamOnError', 'streamOnError', 'serverErrorHandler', 'onFailure']);

function files(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? files(path) : entry.name.endsWith('.js') ? [path] : [];
	});
}
function walk(node, visit) {
	if (!node || typeof node !== 'object') return;
	visit(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) for (const child of value) walk(child, visit);
		else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value, visit);
	}
}
/** The name behind `x`, `a.x`, `a?.['x']` and the left or right side of `x ?? y`. */
function names(node) {
	if (node?.type === 'ChainExpression' || node?.type === 'ParenthesizedExpression') return names(node.expression);
	if (node?.type === 'Identifier') return [node.name];
	if (node?.type === 'MemberExpression') return node.computed ? [node.property.value] : [node.property.name];
	if (node?.type === 'LogicalExpression') return [...names(node.left), ...names(node.right)];
	if (node?.type === 'ConditionalExpression') return [...names(node.consequent), ...names(node.alternate)];
	return [];
}

const failures = [];
let total = 0;
for (const path of [join(root, 'src/server.js'), ...files(join(root, 'src/server'))]) {
	const ast = parse(readFileSync(path, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', locations: true });
	const known = new Set(reporters);
	walk(ast, (node) => {
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && names(node.init).some(name => reporters.has(name))) known.add(node.id.name);
		if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && names(node.right).some(name => reporters.has(name))) known.add(node.left.name);
		// `const { onError: tell = null } = options`
		if (node.type === 'Property' && reporters.has(node.key.name)) {
			const local = node.value.type === 'AssignmentPattern' ? node.value.left : node.value;
			if (local.type === 'Identifier') known.add(local.name);
		}
	});
	walk(ast, (node) => {
		if (node.type !== 'CallExpression') return;
		if (node.callee.name === '_report') total++;
		const called = names(node.callee);
		// reporter.call(x) and reporter.apply(x) too.
		if (node.callee.type === 'MemberExpression' && ['call', 'apply'].includes(node.callee.property.name)) called.push(...names(node.callee.object));
		const name = called.find(entry => (node.callee.type === 'MemberExpression' ? reporters : known).has(entry));
		if (name) failures.push(`${relative(root, path).replaceAll('\\', '/')}:${node.loc.start.line} calls ${name}() directly; use _report() from src/server/reporter.js`);
	});
}
if (failures.length > 0) {
	console.error('check-reporters FAILED:\n  ' + failures.join('\n  '));
	process.exit(1);
}
console.log(`check-reporters OK (${total} calls through _report)`);
