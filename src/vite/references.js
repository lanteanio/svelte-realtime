// @ts-check

/** @param {any} pattern @param {Set<string>} names */
export function _bindingNames(pattern, names) {
	if (pattern?.type === 'Identifier') names.add(pattern.name);
	else if (pattern?.type === 'AssignmentPattern' || pattern?.type === 'RestElement') _bindingNames(pattern.left ?? pattern.argument, names);
	else if (pattern?.type === 'ObjectPattern') for (const item of pattern.properties) _bindingNames(item.value ?? item.argument, names);
	else if (pattern?.type === 'ArrayPattern') for (const item of pattern.elements) _bindingNames(item, names);
}

/**
 * Collect the names a piece of code reads. Property names, type annotations and
 * names a function or block declares itself do not count.
 * @param {any} node
 * @param {Set<string>} names
 * @param {Set<string>} [shadowed]
 * @param {(node: any) => boolean} [skip] true to leave a node out
 */
export function _references(node, names, shadowed = new Set(), skip = () => false) {
	if (!node || typeof node !== 'object' || skip(node)) return;
	if (node.type?.startsWith('TS')) return _references(node.expression, names, shadowed, skip);
	if (node.type === 'Identifier') { if (!shadowed.has(node.name)) names.add(node.name); return; }
	if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ObjectMethod' || node.type === 'ClassMethod' || node.type === 'ClassPrivateMethod') {
		const local = new Set(shadowed);
		_bindingNames(node.id, local);
		for (const param of node.params) _bindingNames(param, local);
		for (const param of node.params) _references(param, names, local, skip);
		_references(node.body, names, local, skip);
		return;
	}
	if (node.type === 'BlockStatement') {
		const local = new Set(shadowed);
		for (const item of node.body) {
			const declaration = item.type === 'ExportNamedDeclaration' ? item.declaration : item;
			if (declaration?.type === 'VariableDeclaration') for (const variable of declaration.declarations) _bindingNames(variable.id, local);
			if (declaration?.type === 'FunctionDeclaration' || declaration?.type === 'ClassDeclaration') _bindingNames(declaration.id, local);
		}
		for (const item of node.body) _references(item, names, local, skip);
		return;
	}
	if (node.type === 'CatchClause') {
		const local = new Set(shadowed);
		_bindingNames(node.param, local);
		_references(node.body, names, local, skip);
		return;
	}
	if (node.type === 'ForOfStatement' || node.type === 'ForInStatement' || node.type === 'ForStatement') {
		const local = new Set(shadowed);
		const binding = node.type === 'ForStatement' ? node.init : node.left;
		if (binding?.type === 'VariableDeclaration') for (const item of binding.declarations) _bindingNames(item.id, local);
		if (node.type === 'ForStatement') {
			_references(node.init, names, local, skip);
			_references(node.test, names, local, skip);
			_references(node.update, names, local, skip);
		} else _references(node.right, names, shadowed, skip);
		_references(node.body, names, local, skip);
		return;
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === 'params' || (key === 'id' && node.type !== 'VariableDeclarator') || ((key === 'key' || key === 'property') && !node.computed)) continue;
		if (Array.isArray(value)) for (const item of value) _references(item, names, shadowed, skip);
		else if (value && typeof value === 'object') _references(value, names, shadowed, skip);
	}
}

/**
 * Whether a specifier names a package or a module of the platform, not a file
 * of the app. Call it for one the bundler could not find: an alias such as
 * `@/lib` or `$lib` is never mistaken for a package.
 * @param {string} specifier
 */
export function _isPackageImport(specifier) {
	return /^(?:[a-z]{2,}:|\$(?:app|env)\/|(?:@\w[\w.-]*\/)?\w[\w.-]*(?:\/|$))/i.test(specifier);
}
