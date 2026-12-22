#!/usr/bin/env node
// Classify and check examples in the quick start, the shipped guides and the type docs.
import { documentationFiles, typeDocFiles } from './documentation-files.js';
import { isScriptEntry } from './script-entry.js';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import MarkdownIt from 'markdown-it';
import { compile as compileSvelte } from 'svelte/compiler';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const markdown = new MarkdownIt({ html: true, linkify: true, typographer: false });
const COMPILER_CHANNEL = new Map([
	['js', 'acorn'],
	['ts', 'typescript'],
	['svelte', 'svelte'],
	['json', 'json'],
	['yaml', 'yaml']
]);
const LANGUAGE_ALIASES = new Map([
	['javascript', 'js'],
	['typescript', 'ts'],
	['yml', 'yaml'],
	['shell', 'sh'],
	['text', 'plain']
]);
const COMMAND_LANGUAGES = new Set(['bash', 'sh']);
const CONFIG_LANGUAGES = new Set(['dockerfile', 'ini', 'nginx', 'sql']);
const OUTPUT_LANGUAGES = new Set(['plain']);
const NODE_BUILTINS = new Set(builtinModules);
const MARKER_PATTERN = /^<!--\s*doc-code:\s*([a-z-]+)((?:\s+[a-z]+="[^"]*")*)\s*-->$/;
const MARKER_DIRECTIVES = new Map([
	['fragment', ['reason']],
	['ambient', ['names']],
	['no-run', ['reason']]
]);
const NO_RUN_VOCABULARY = ['external-service', 'requires-browser', 'app-context'];

/**
 * Standard globals a runnable block may reference. Pinned explicitly (rather
 * than read from globalThis) so classification is deterministic across Node
 * versions. Node-runnable names only: browser-only globals (window, document,
 * localStorage, ...) are deliberately absent, so a block using them is not
 * classed runnable.
 */
const STANDARD_AMBIENT = new Set([
	'console', 'JSON', 'Math', 'Date', 'URL', 'URLSearchParams', 'URLPattern',
	'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate',
	'clearImmediate', 'queueMicrotask', 'structuredClone', 'crypto', 'fetch',
	'performance', 'process', 'Buffer', 'TextEncoder', 'TextDecoder',
	'AbortController', 'AbortSignal', 'Promise', 'Symbol', 'Object', 'Array',
	'String', 'Number', 'Boolean', 'BigInt', 'Map', 'Set', 'WeakMap', 'WeakSet',
	'WeakRef', 'FinalizationRegistry', 'Proxy', 'Reflect', 'RegExp', 'Error',
	'TypeError', 'RangeError', 'SyntaxError', 'EvalError', 'ReferenceError',
	'URIError', 'AggregateError', 'Function', 'ArrayBuffer', 'SharedArrayBuffer',
	'DataView', 'Atomics', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
	'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array',
	'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Intl', 'globalThis',
	'undefined', 'NaN', 'Infinity', 'isNaN', 'isFinite', 'parseInt',
	'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI',
	'decodeURI', 'atob', 'btoa', 'Blob', 'File', 'FormData', 'Headers',
	'Request', 'Response', 'Event', 'EventTarget', 'MessageChannel',
	'MessagePort', 'MessageEvent', 'BroadcastChannel', 'ReadableStream',
	'WritableStream', 'TransformStream', 'CompressionStream',
	'DecompressionStream', 'DOMException', 'reportError'
]);

/** Universal object-protocol members exempt from the declaration-text check. */
const UNIVERSAL_MEMBERS = new Set([
	'then', 'catch', 'finally', 'toString', 'valueOf', 'call', 'apply', 'bind',
	'hasOwnProperty', 'name', 'length', 'constructor'
]);

function normalized(source) {
	return source.replace(/\r\n?/g, '\n');
}

function languageOf(info) {
	const language = info.trim().split(/\s+/, 1)[0].toLowerCase() || 'plain';
	return LANGUAGE_ALIASES.get(language) || language;
}

let cachedPackage = null;
function packageMeta(rootDirectory) {
	if (rootDirectory === root && cachedPackage) return cachedPackage;
	const meta = JSON.parse(readFileSync(join(rootDirectory, 'package.json'), 'utf8'));
	if (rootDirectory === root) cachedPackage = meta;
	return meta;
}

function parseMarkerLine(line) {
	const trimmed = line.replace(/^[>\s]+/, '').trim();
	const match = MARKER_PATTERN.exec(trimmed);
	if (!match) return trimmed.includes('doc-code:') ? { error: 'malformed doc-code marker: ' + trimmed } : null;
	const directive = match[1];
	const expected = MARKER_DIRECTIVES.get(directive);
	if (!expected) return { error: 'unknown doc-code directive: ' + directive };
	const attributes = {};
	for (const pair of match[2].matchAll(/([a-z]+)="([^"]*)"/g)) attributes[pair[1]] = pair[2];
	for (const required of expected) {
		if (!attributes[required] || !attributes[required].trim()) {
			return { error: 'doc-code ' + directive + ' marker requires ' + required + '="..."' };
		}
	}
	return { directive, attributes };
}

/**
 * @param {string} source
 * @param {string} document
 */
export function inventoryMarkdown(source, document = 'README.md') {
	const text = normalized(source);
	const lines = text.split('\n');
	const tokens = markdown.parse(text, {});
	const headings = [];
	const blocks = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type === 'heading_open') {
			const level = Number(token.tag.slice(1));
			headings.length = level;
			headings[level - 1] = tokens[index + 1]?.content?.trim() || token.tag;
			continue;
		}
		if (token.type !== 'fence') continue;
		const language = languageOf(token.info);
		const fenceLine = token.map?.[0] || 0;
		const marker = fenceLine > 0 ? parseMarkerLine(lines[fenceLine - 1] || '') : null;
		blocks.push({
			document,
			language,
			unnamed: !token.info.trim(),
			line: fenceLine + 1,
			section: headings.filter(Boolean).join(' > ') || 'Document',
			content: normalized(token.content),
			marker
		});
	}
	return blocks;
}

/**
 * The fenced examples in the doc comments of a declaration file, with their
 * lines in that file.
 *
 * @param {string} source
 * @param {string} document
 */
export function inventoryTypeDocs(source, document) {
	const text = normalized(source);
	const blocks = [];
	for (const comment of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
		const before = text.slice(0, comment.index).split('\n').length - 1;
		const body = comment[0].slice(3, -2).split('\n').map(line => line.replace(/^\s*\* ?/, '')).join('\n');
		for (const block of inventoryMarkdown(body, document)) {
			blocks.push({ ...block, line: before + block.line, section: 'Type docs' });
		}
	}
	return blocks;
}

function diagnosticText(diagnostic) {
	return ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
}

function transpileTs(content) {
	return ts.transpileModule(content, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	}).outputText;
}

/** Return null when a standalone block parses, otherwise its first error. */
export function syntaxProblem(block) {
	try {
		if (block.language === 'js') {
			acorn.parse(block.content, {
				ecmaVersion: 'latest',
				sourceType: 'module',
				allowHashBang: true
			});
		} else if (block.language === 'ts') {
			const result = ts.transpileModule(block.content, {
				compilerOptions: {
					target: ts.ScriptTarget.ES2022,
					module: ts.ModuleKind.ESNext
				},
				fileName: 'readme-snippet.ts',
				reportDiagnostics: true
			});
			const error = result.diagnostics?.find((item) => item.category === ts.DiagnosticCategory.Error);
			if (error) return diagnosticText(error);
			acorn.parse(result.outputText, { ecmaVersion: 'latest', sourceType: 'module' });
		} else if (block.language === 'svelte') {
			compileSvelte(block.content, { filename: 'README-snippet.svelte', generate: false });
		} else if (block.language === 'json') {
			JSON.parse(block.content);
		} else if (block.language === 'yaml') {
			parseYaml(block.content, { uniqueKeys: true });
		}
		return null;
	} catch (error) {
		return error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
	}
}

// ---------------------------------------------------------------------------
// Static module analysis (imports + free identifiers) for the runnable gate.
// ---------------------------------------------------------------------------

function walkAst(node, parent, key, visit) {
	if (!node || typeof node.type !== 'string') return;
	visit(node, parent, key);
	for (const [childKey, value] of Object.entries(node)) {
		if (childKey === 'type' || childKey === 'loc' || childKey === 'range') continue;
		if (Array.isArray(value)) {
			for (const item of value) walkAst(item, node, childKey, visit);
		} else if (value && typeof value === 'object') {
			walkAst(value, node, childKey, visit);
		}
	}
}

function patternNames(pattern, into) {
	walkAst(pattern, null, null, (node, parent, key) => {
		if (node.type !== 'Identifier') return;
		if (parent?.type === 'Property' && key === 'key' && !parent.computed) return;
		if (parent?.type === 'MemberExpression') return;
		if (parent?.type === 'AssignmentPattern' && key === 'right') return;
		into.add(node.name);
	});
}

/**
 * Compute a JS/TS block's import specifiers and free (undeclared) identifiers.
 * TS content is transpiled (type semantics are checked separately by
 * typeCheckProblem). Declaration collection is scope-flat: a name declared
 * anywhere in the block counts as bound, which can only under-report frees;
 * execution in the packed harness is the final oracle.
 */
export function analyzeModule(block) {
	let source = block.content;
	if (block.language === 'ts') source = transpileTs(source);
	let program;
	try {
		program = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
	} catch (error) {
		return { problem: error instanceof Error ? error.message.split('\n', 1)[0] : String(error) };
	}
	const imports = [];
	if (block.language === 'ts') {
		const original = ts.createSourceFile('README.ts', block.content, ts.ScriptTarget.Latest, true);
		for (const statement of original.statements) {
			if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) imports.push(statement.moduleSpecifier.text);
		}
	}
	let dynamicImport = false;
	const declared = new Set();
	const referenced = new Set();
	walkAst(program, null, null, (node, parent, key) => {
		switch (node.type) {
			case 'ImportDeclaration':
				imports.push(node.source.value);
				break;
			case 'ImportExpression':
				if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
					imports.push(node.source.value);
				} else {
					dynamicImport = true;
				}
				break;
			case 'ExportNamedDeclaration':
			case 'ExportAllDeclaration':
				if (node.source) imports.push(node.source.value);
				break;
			case 'ImportDefaultSpecifier':
			case 'ImportSpecifier':
			case 'ImportNamespaceSpecifier':
				declared.add(node.local.name);
				break;
			case 'VariableDeclarator':
				patternNames(node.id, declared);
				break;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				if (node.id) declared.add(node.id.name);
				for (const param of node.params) patternNames(param, declared);
				break;
			case 'ClassDeclaration':
			case 'ClassExpression':
				if (node.id) declared.add(node.id.name);
				break;
			case 'CatchClause':
				if (node.param) patternNames(node.param, declared);
				break;
			case 'Identifier': {
				if (!parent) break;
				if (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) break;
				if (parent.type === 'Property' && key === 'key' && !parent.computed) break;
				if ((parent.type === 'PropertyDefinition' || parent.type === 'MethodDefinition') &&
					key === 'key' && !parent.computed) break;
				if (parent.type === 'ImportSpecifier' || parent.type === 'ImportDefaultSpecifier' ||
					parent.type === 'ImportNamespaceSpecifier') break;
				if (parent.type === 'ExportSpecifier') break;
				if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' ||
					parent.type === 'ContinueStatement') break;
				if (parent.type === 'MetaProperty') break;
				referenced.add(node.name);
				break;
			}
		}
	});
	const free = [...referenced].filter((name) => !declared.has(name) && !STANDARD_AMBIENT.has(name)).sort();
	const runtimeSource = source
		.replace(/^\s*export\s*\{\s*\}\s*;?\s*$/gm, '')
		.replace(/^\s*import[^\n]*$/gm, '')
		// The TS transpiler injects a bare "use strict" directive even when a
		// block is types-only; a directive alone is not runtime code.
		.replace(/^\s*(['"])use strict\1;?\s*$/gm, '')
		.trim();
	return { imports, free, dynamicImport, hasRuntimeCode: runtimeSource.length > 0 };
}

function isPackageSpecifier(specifier, packageName) {
	return specifier === packageName || specifier.startsWith(packageName + '/');
}

function isBuiltinSpecifier(specifier) {
	return specifier.startsWith('node:') || NODE_BUILTINS.has(specifier);
}

function splitSpecifiers(imports, packageName) {
	const appContext = [];
	for (const specifier of imports) {
		if (isPackageSpecifier(specifier, packageName) || isBuiltinSpecifier(specifier)) continue;
		appContext.push(specifier);
	}
	return { appContext };
}

// ---------------------------------------------------------------------------
// Package declaration surface (existence of imports, and of member accesses).
// ---------------------------------------------------------------------------

function declarationTarget(pkg, specifier) {
	const key = specifier === pkg.name
		? '.'
		: specifier.startsWith(pkg.name + '/') ? './' + specifier.slice(pkg.name.length + 1) : null;
	if (key === null) return null;
	const exported = pkg.exports?.[key];
	if (typeof exported === 'string') return exported;
	return exported?.types || null;
}

const declarationExportsCache = new Map();
function declarationExports(source) {
	if (!declarationExportsCache.has(source)) declarationExportsCache.set(source, readDeclarationExports(source));
	return declarationExportsCache.get(source);
}

function readDeclarationExports(source) {
	const file = ts.createSourceFile('package-entry.d.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const names = new Set();
	let hasDefault = false;
	const exported = (statement) => statement.modifiers?.some((modifier) =>
		modifier.kind === ts.SyntaxKind.ExportKeyword
	);
	for (const statement of file.statements) {
		if (ts.isExportAssignment(statement)) {
			hasDefault = true;
			continue;
		}
		if (ts.isExportDeclaration(statement) && statement.exportClause &&
			ts.isNamedExports(statement.exportClause)) {
			for (const element of statement.exportClause.elements) names.add(element.name.text);
			continue;
		}
		if (!exported(statement)) continue;
		if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
			hasDefault = true;
		}
		if (statement.name?.text) names.add(statement.name.text);
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
			}
		}
	}
	return { names, hasDefault };
}

const exportNamesCache = new Map();
function packageExportNames(directory) {
	if (exportNamesCache.has(directory)) return exportNamesCache.get(directory);
	const pkg = packageMeta(directory), names = new Set();
	for (const key of Object.keys(pkg.exports || {})) {
		const text = declarationClosureText(pkg.name + (key === '.' ? '' : key.slice(1)), directory);
		if (text) for (const name of declarationExports(text).names) names.add(name);
	}
	exportNamesCache.set(directory, names);
	return names;
}

function scriptSource(block) {
	if (block.language !== 'svelte') return block.content;
	return [...block.content.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
		.map((match) => match[1])
		.join('\n');
}

/**
 * The declaration text behind a package specifier, including the transitive
 * closure of relative .d.ts files it imports or re-exports, so a member
 * declared one file over still counts as present.
 */
function declarationClosureText(specifier, rootDirectory) {
	const pkg = packageMeta(rootDirectory);
	const target = declarationTarget(pkg, specifier);
	if (target === null) return null;
	const entry = join(rootDirectory, target.replace(/^\.\//, ''));
	if (!existsSync(entry)) return null;
	const visited = new Set();
	const queue = [entry];
	let text = '';
	while (queue.length) {
		const path = queue.pop();
		if (visited.has(path)) continue;
		visited.add(path);
		if (!existsSync(path)) continue;
		const source = readFileSync(path, 'utf8');
		text += source + '\n';
		const base = dirname(path);
		for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
			const relative = match[1];
			const candidates = [
				join(base, relative),
				join(base, relative.replace(/\.js$/, '.d.ts')),
				join(base, relative + '.d.ts'),
				join(base, relative, 'index.d.ts')
			];
			const found = candidates.find((candidate) => candidate.endsWith('.d.ts') && existsSync(candidate));
			if (found) queue.push(found);
		}
	}
	return text;
}

/** Verify imports from this package against the declaration behind exports. */
export function packageImportProblems(block, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const source = scriptSource(block);
	if (!source.trim()) return [];
	const file = ts.createSourceFile('README-imports.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const problems = [];
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		const specifier = statement.moduleSpecifier.text;
		if (!isPackageSpecifier(specifier, pkg.name)) continue;
		const target = declarationTarget(pkg, specifier);
		if (target === null) {
			problems.push('package subpath is not exported: ' + specifier);
			continue;
		}
		const declarationPath = join(rootDirectory, target.replace(/^\.\//, ''));
		if (!existsSync(declarationPath)) {
			problems.push('package declaration is missing for ' + specifier + ': ' + target);
			continue;
		}
		const available = declarationExports(readFileSync(declarationPath, 'utf8'));
		const clause = statement.importClause;
		if (!clause) continue;
		if (clause.name && !available.hasDefault) {
			problems.push(specifier + ' has no declared default export');
		}
		if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
			for (const element of clause.namedBindings.elements) {
				const imported = (element.propertyName || element.name).text;
				if (!available.names.has(imported)) {
					problems.push(specifier + ' has no declared export ' + imported);
				}
			}
		}
	}
	return problems;
}

/**
 * API-surface gate: every member accessed or destructured off a binding that
 * was imported from this package must appear in the corresponding subpath's
 * declaration text (transitive over its relative .d.ts imports). A README
 * example calling a removed or renamed helper fails here.
 */
export function memberSurfaceProblems(block, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const source = scriptSource(block);
	if (!source.trim()) return [];
	const file = ts.createSourceFile('README-members.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const bindings = new Map();
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		const specifier = statement.moduleSpecifier.text;
		if (!isPackageSpecifier(specifier, pkg.name)) continue;
		const clause = statement.importClause;
		if (!clause) continue;
		if (clause.name) bindings.set(clause.name.text, specifier);
		if (clause.namedBindings) {
			if (ts.isNamespaceImport(clause.namedBindings)) {
				bindings.set(clause.namedBindings.name.text, specifier);
			} else {
				for (const element of clause.namedBindings.elements) {
					bindings.set(element.name.text, specifier);
				}
			}
		}
	}
	if (bindings.size === 0) return [];
	const accessed = new Map();
	const record = (binding, member) => {
		if (UNIVERSAL_MEMBERS.has(member)) return;
		const specifier = bindings.get(binding);
		if (!accessed.has(specifier)) accessed.set(specifier, new Set());
		accessed.get(specifier).add(member);
	};
	const visit = (node) => {
		if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
			bindings.has(node.expression.text)) {
			record(node.expression.text, node.name.text);
		} else if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) &&
			bindings.has(node.expression.text) && ts.isStringLiteral(node.argumentExpression)) {
			record(node.expression.text, node.argumentExpression.text);
		} else if (ts.isVariableDeclaration(node) && node.initializer &&
			ts.isIdentifier(node.initializer) && bindings.has(node.initializer.text) &&
			ts.isObjectBindingPattern(node.name)) {
			for (const element of node.name.elements) {
				const property = element.propertyName && ts.isIdentifier(element.propertyName)
					? element.propertyName.text
					: ts.isIdentifier(element.name) ? element.name.text : null;
				if (property) record(node.initializer.text, property);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	const problems = [];
	for (const [specifier, members] of accessed) {
		const text = declarationClosureText(specifier, rootDirectory);
		if (text === null) continue; // packageImportProblems already reports it
		for (const member of [...members].sort()) {
			if (!new RegExp('\\b' + member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(text)) {
				problems.push(specifier + ' declaration does not mention member ' + member);
			}
		}
	}
	return problems;
}

// ---------------------------------------------------------------------------
// Real TypeScript checking for the 'typescript' channel.
// ---------------------------------------------------------------------------

let previousProgram = null;

/**
 * Type-check a TS block with a real program: package imports resolve to this
 * repo's own .d.ts files, node builtins to @types/node, third-party modules to
 * node_modules. Ambient identifiers a block legitimately gets from app context
 * must be declared via <!-- doc-code: ambient names="..." -->; tutorial blocks
 * may import unresolvable app modules, which are shimmed as any.
 */
export function typeCheckProblem(block, { ambientNames = [], tutorial = false } = {}, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const virtualDirectory = join(rootDirectory, '.doc-code-virtual');
	const blockPath = join(virtualDirectory, 'block.ts');
	const ambientPath = join(virtualDirectory, 'ambient.d.ts');
	const virtualFiles = new Map([[normalizePath(blockPath), block.content]]);
	if (ambientNames.length) {
		virtualFiles.set(
			normalizePath(ambientPath),
			ambientNames.map((name) => 'declare const ' + name + ': any;').join('\n') + '\n'
		);
	}
	const options = checkerOptions(rootDirectory);
	const host = ts.createCompilerHost(options, true);
	overlayFiles(host, path => virtualFiles.get(normalizePath(path)));
	let shimCounter = 0;
	host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions) => literals.map((literal) => {
		const specifier = literal.text;
		if (isPackageSpecifier(specifier, pkg.name)) return resolvePackageTypes(specifier, rootDirectory);
		const resolved = ts.resolveModuleName(specifier, containingFile, compilerOptions, host, undefined, redirected);
		if (resolved.resolvedModule) return { resolvedModule: resolved.resolvedModule };
		if (tutorial) {
			const shimPath = join(virtualDirectory, 'shim-' + shimCounter++ + '.d.ts');
			virtualFiles.set(normalizePath(shimPath), tutorialShim(block.content, specifier));
			return {
				resolvedModule: {
					resolvedFileName: shimPath,
					extension: ts.Extension.Dts,
					isExternalLibraryImport: true
				}
			};
		}
		return { resolvedModule: undefined };
	});
	const rootNames = [blockPath];
	if (ambientNames.length) rootNames.push(ambientPath);
	const program = ts.createProgram({ rootNames, options, host, oldProgram: previousProgram ?? undefined });
	previousProgram = program;
	const blockSource = program.getSourceFile(blockPath);
	const diagnostics = [
		...program.getSyntacticDiagnostics(blockSource),
		...program.getSemanticDiagnostics(blockSource)
	].filter((item) => item.category === ts.DiagnosticCategory.Error);
	if (!diagnostics.length) return null;
	const first = diagnostics[0];
	let position = '';
	if (first.file && typeof first.start === 'number') {
		const where = first.file.getLineAndCharacterOfPosition(first.start);
		position = ' (' + (where.line + 1) + ':' + (where.character + 1) + ')';
	}
	return 'TS' + first.code + position + ': ' + diagnosticText(first);
}

function checkerOptions(rootDirectory) {
	return {
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		esModuleInterop: true,
		types: [
			...(existsSync(join(rootDirectory, 'node_modules', '@types', 'node')) ? ['node'] : []),
			...(existsSync(join(rootDirectory, 'node_modules', 'svelte', 'package.json')) ? ['svelte'] : [])
		],
		lib: ['lib.es2023.d.ts', 'lib.dom.d.ts']
	};
}

/** Let the compiler read the files that exist only here. */
function overlayFiles(host, contentOf) {
	const { fileExists, readFile, getSourceFile } = host;
	host.fileExists = (path) => contentOf(path) !== undefined || fileExists.call(host, path);
	host.readFile = (path) => contentOf(path) ?? readFile.call(host, path);
	host.getSourceFile = (path, languageVersionOrOptions, onError, shouldCreate) => {
		const content = contentOf(path);
		return content !== undefined
			? ts.createSourceFile(path, content, languageVersionOrOptions, true)
			: getSourceFile.call(host, path, languageVersionOrOptions, onError, shouldCreate);
	};
}

/** The declaration file behind a specifier of this package. */
function resolvePackageTypes(specifier, rootDirectory) {
	const target = declarationTarget(packageMeta(rootDirectory), specifier);
	const path = target === null ? null : join(rootDirectory, target.replace(/^\.\//, ''));
	if (path === null || !existsSync(path)) return { resolvedModule: undefined };
	return { resolvedModule: { resolvedFileName: path, extension: ts.Extension.Dts, isExternalLibraryImport: false } };
}

function normalizePath(path) {
	return path.replace(/\\/g, '/').toLowerCase();
}

function tutorialShim(blockContent, specifier) {
	const file = ts.createSourceFile('shim-scan.ts', blockContent, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		if (statement.moduleSpecifier.text !== specifier) continue;
		const clause = statement.importClause;
		if (!clause) return 'export {};\n';
		if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
			return 'declare const shim: any;\nexport = shim;\n';
		}
		const lines = [];
		if (clause.name) lines.push('declare const shimDefault: any;', 'export default shimDefault;');
		if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
			for (const element of clause.namedBindings.elements) {
				const name = (element.propertyName || element.name).text;
				lines.push('export const ' + name + ': any;', 'export type ' + name + ' = any;');
			}
		}
		return lines.join('\n') + '\n';
	}
	return 'export {};\n';
}

// ---------------------------------------------------------------------------
// Classification.
// ---------------------------------------------------------------------------

// What a JavaScript example cannot annotate: parameters without a type
// (7006, 7031) and values of type unknown (18046, and 2339 on the {} that ?.
// makes of unknown).
const UNTYPED_IN_JS = new Set([7006, 7031, 18046]);
// Names (2304, 2552, 2582, 18004) and modules (2307) that the app around a
// type-doc example provides.
const FROM_THE_APP = new Set([2304, 2307, 2552, 2582, 18004]);

/**
 * Type-check the js and ts examples of the type docs, each as a module of its
 * own in one program. A hover does not repeat imports, so a name that the entry
 * of the example exports counts as imported. TypeScript gives other unknown
 * names the type any, as an app's own helpers.
 */
function typeDocProblems(blocks, rootDirectory) {
	const directory = join(rootDirectory, '.doc-code-virtual');
	const files = new Map();
	for (const [index, block] of blocks.entries()) {
		const path = join(directory, 'type-doc-' + index + (block.language === 'ts' ? '.ts' : '.js'));
		const entry = entryOf(block.document, rootDirectory);
		const analysis = analyzeModule(block);
		const names = entry ? analysis.free.filter(name => entry.names.has(name)) : [];
		const prefix = names.length ? 'import { ' + names.join(', ') + " } from '" + entry.specifier + "'; " : '';
		files.set(normalizePath(path), { path, block, prefix, content: prefix + block.content });
	}
	const options = { ...checkerOptions(rootDirectory), allowJs: true, checkJs: true, moduleDetection: ts.ModuleDetectionKind.Force };
	const host = ts.createCompilerHost(options, true);
	overlayFiles(host, path => files.get(normalizePath(path))?.content);
	host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions) => literals.map((literal) =>
		isPackageSpecifier(literal.text, packageMeta(rootDirectory).name)
			? resolvePackageTypes(literal.text, rootDirectory)
			: { resolvedModule: ts.resolveModuleName(literal.text, containingFile, compilerOptions, host, undefined, redirected).resolvedModule });
	const program = ts.createProgram({ rootNames: [...files.values()].map(file => file.path), options, host });
	const problems = [];
	for (const { path, block, prefix } of files.values()) {
		const file = program.getSourceFile(path);
		for (const item of [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]) {
			if (item.category !== ts.DiagnosticCategory.Error) continue;
			const text = diagnosticText(item);
			if (FROM_THE_APP.has(item.code) && !text.includes("'" + packageMeta(rootDirectory).name)) continue;
			if (block.language === 'js' && (UNTYPED_IN_JS.has(item.code) ||
				(item.code === 2339 && text.endsWith("does not exist on type '{}'.")))) continue;
			const where = file.getLineAndCharacterOfPosition(item.start);
			const column = where.character + 1 - (where.line === 0 ? prefix.length : 0);
			problems.push(block.document + ':' + (block.line + 1 + where.line) + ': typescript failed: TS' + item.code +
				' (column ' + column + '): ' + text);
		}
	}
	return problems;
}

/** The package entry whose types are in this file. */
function entryOf(document, rootDirectory) {
	const pkg = packageMeta(rootDirectory);
	const key = Object.keys(pkg.exports || {}).filter(name => name !== '.').find(name => pkg.exports[name]?.types === './' + document);
	if (!key) return null;
	const { names } = declarationExports(readFileSync(join(rootDirectory, document), 'utf8'));
	return { specifier: pkg.name + key.slice(1), names };
}

/** `export default live(...)`, also through a name: $live exposes named exports only. */
function defaultLiveExport(block) {
	const program = acorn.parse(block.language === 'ts' ? transpileTs(block.content) : block.content,
		{ ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true });
	const isLive = (node) => {
		if (node?.type === 'CallExpression') return isLive(node.callee) || node.arguments.some(isLive);
		if (node?.type === 'MemberExpression') return isLive(node.object);
		return node?.type === 'Identifier' && (node.name === 'live' || liveNames.has(node.name));
	};
	const liveNames = new Set();
	for (const { type, declaration, declarations = declaration?.declarations } of program.body) {
		if (type === 'ExportDefaultDeclaration') continue;
		for (const { id, init } of declarations ?? []) if (init?.type === 'CallExpression' && isLive(init)) liveNames.add(id.name);
	}
	const isLiveExport = (node) => node.type === 'Identifier' ? liveNames.has(node.name) : node.type === 'CallExpression' && isLive(node);
	const statement = program.body.find(node => node.type === 'ExportDefaultDeclaration' ? isLiveExport(node.declaration)
		: node.type === 'ExportNamedDeclaration' && !node.source && node.specifiers.some(({ local, exported }) => exported.name === 'default' && isLiveExport(local)));
	return statement ? statement.loc.start.line : null;
}

/**
 * Classify one inventoried block. Returns { record } on success or
 * { errors: [...] } when the block cannot be classified without human action
 * (unmarked parse failure, marker misuse, unknown language).
 */
export function classifyBlock(block, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const where = block.document + ':' + block.line;
	const marker = block.marker;
	if (marker?.error) return { errors: [where + ': ' + marker.error] };
	if (COMMAND_LANGUAGES.has(block.language)) {
		return { record: { classification: 'command', channel: 'manual-command' } };
	}
	if (CONFIG_LANGUAGES.has(block.language)) {
		return { record: { classification: 'config', channel: 'manual-config' } };
	}
	if (OUTPUT_LANGUAGES.has(block.language)) {
		return { record: { classification: 'output', channel: 'reviewed-output' } };
	}
	const compiler = COMPILER_CHANNEL.get(block.language);
	if (!compiler) {
		return { errors: [where + ': no compiler channel for language ' + block.language + '; use a supported language or fence it as output'] };
	}
	if (/@ts-(?:ignore|nocheck|expect-error)\b/.test(block.content)) return { errors: [where + ': an example must not silence the type check'] };
	const problem = syntaxProblem(block);
	if (marker?.directive === 'fragment') {
		if (problem === null) {
			return { errors: [where + ': fragment marker on a block that parses standalone; remove the marker'] };
		}
		return {
			record: {
				classification: 'fragment',
				channel: 'reviewed-fragment',
				reason: marker.attributes.reason.slice(0, 240)
			}
		};
	}
	if (problem !== null) {
		return {
			errors: [
				where + ': ' + compiler + ' failed: ' + problem +
				(block.typeDocs ? '' : ' (a deliberate excerpt needs <!-- doc-code: fragment reason="..." --> on the line above the fence)')
			]
		};
	}
	if (block.language === 'json' || block.language === 'yaml') {
		return { record: { classification: 'syntax', channel: compiler } };
	}
	if (marker?.directive === 'no-run') {
		const reason = marker.attributes.reason;
		if (!NO_RUN_VOCABULARY.some((token) => reason === token || reason.startsWith(token + ':') || reason.startsWith(token + ' '))) {
			return { errors: [where + ': no-run reason must start with one of: ' + NO_RUN_VOCABULARY.join(', ')] };
		}
		return { record: { classification: 'syntax', channel: compiler, reason: 'not runnable: ' + reason } };
	}
	if (block.language === 'svelte') {
		const scriptBlock = { language: 'ts', content: scriptSource(block) };
		const analysis = scriptBlock.content.trim() ? analyzeModule(scriptBlock) : { imports: [] };
		const { appContext } = splitSpecifiers(analysis.imports || [], pkg.name);
		if (appContext.length) {
			return {
				record: {
					classification: 'tutorial',
					channel: 'app-context',
					reason: 'app-context imports: ' + appContext.join(', ')
				}
			};
		}
		return { record: { classification: 'syntax', channel: compiler, reason: 'not runnable: browser-component' } };
	}
	const analysis = analyzeModule(block);
	if (analysis.problem) {
		return { errors: [where + ': ' + compiler + ' failed: ' + analysis.problem] };
	}
	const defaultExport = defaultLiveExport(block);
	if (defaultExport !== null) {
		return { errors: [block.document + ':' + (block.line + defaultExport) + ': $live exposes named exports only; use export const <name> = live(...)'] };
	}
	if (block.typeDocs) {
		return { record: { classification: 'syntax', channel: compiler, reason: 'not runnable: type docs' } };
	}
	const declaredAmbient = marker?.directive === 'ambient' ? marker.attributes.names.split(/\s*,\s*|\s+/) : [];
	const missingImports = analysis.free.filter(name => packageExportNames(rootDirectory).has(name) && !declaredAmbient.includes(name));
	if (missingImports.length) return { errors: [where + ': package exports need imports or explicit ambient names: ' + missingImports.join(', ')] };
	const { appContext } = splitSpecifiers(analysis.imports, pkg.name);
	if (appContext.length || analysis.dynamicImport) {
		const detail = appContext.length ? appContext.join(', ') : 'dynamic import';
		return {
			record: {
				classification: 'tutorial',
				channel: 'app-context',
				reason: 'app-context imports: ' + detail
			}
		};
	}
	if (marker?.directive === 'ambient') {
		return {
			record: {
				classification: 'syntax',
				channel: compiler,
				reason: 'not runnable: ambient-identifiers ' + marker.attributes.names
			}
		};
	}
	if (analysis.free.length) {
		return {
			record: {
				classification: 'syntax',
				channel: compiler,
				reason: 'not runnable: ambient-identifiers ' + analysis.free.join(', ')
			}
		};
	}
	if (!analysis.hasRuntimeCode) {
		return {
			record: {
				classification: 'syntax',
				channel: compiler,
				reason: 'not runnable: type-declarations-only'
			}
		};
	}
	return { record: { classification: 'runnable', channel: 'packed-runtime' } };
}

function ambientNamesOf(block) {
	if (block.marker?.directive !== 'ambient') return [];
	return block.marker.attributes.names.split(',').map((name) => name.trim()).filter(Boolean);
}

/** Read every fence, including duplicates, directly from the Markdown being tested. */
export function classifyMarkdown(source, rootDirectory = root, document = 'README.md') {
	const blocks = [];
	const errors = [];
	for (const block of inventoryMarkdown(source, document)) {
		const outcome = classifyBlock(block, rootDirectory);
		if (outcome.errors) errors.push(...outcome.errors);
		else blocks.push({ ...block, ...outcome.record });
	}
	return { blocks, errors };
}

export function checkExamples(source, rootDirectory = root, document = 'README.md') {
	const { blocks, errors } = classifyMarkdown(source, rootDirectory, document);
	for (const block of blocks) {
		if (!['syntax', 'runnable', 'tutorial'].includes(block.classification)) continue;
		const where = block.document + ':' + block.line + ': ';
		for (const problem of packageImportProblems(block, rootDirectory)) errors.push(where + problem);
		for (const problem of memberSurfaceProblems(block, rootDirectory)) errors.push(where + problem);
		if (block.language === 'ts') {
			const problem = typeCheckProblem(block, {
				ambientNames: ambientNamesOf(block),
				tutorial: block.classification === 'tutorial'
			}, rootDirectory);
			if (problem !== null) errors.push(where + 'typescript failed: ' + problem);
		}
	}
	return { blocks, errors };
}

/** Classify the examples in the doc comments of a declaration file. */
export function classifyTypeDocs(source, rootDirectory = root, document = 'src/server.d.ts') {
	const blocks = [];
	const errors = [];
	for (const block of inventoryTypeDocs(source, document)) {
		const outcome = block.marker || block.unnamed
			? { errors: [document + ':' + block.line + (block.marker
				? ': type docs take no doc-code marker; complete the example or split it' : ': name the language of the example')] }
			: classifyBlock({ ...block, typeDocs: true }, rootDirectory);
		if (outcome.errors) errors.push(...outcome.errors);
		else blocks.push({ ...block, ...outcome.record });
	}
	return { blocks, errors };
}

/** Check the type docs in [document, source] pairs with one TypeScript program. */
export function checkTypeDocs(documents, rootDirectory = root) {
	const blocks = [];
	const errors = [];
	for (const [document, source] of documents) {
		const result = classifyTypeDocs(source, rootDirectory, document);
		blocks.push(...result.blocks);
		errors.push(...result.errors);
	}
	for (const block of blocks.filter(({ language }) => language === 'svelte')) {
		const where = block.document + ':' + block.line + ': ';
		for (const problem of packageImportProblems(block, rootDirectory)) errors.push(where + problem);
		for (const problem of memberSurfaceProblems(block, rootDirectory)) errors.push(where + problem);
	}
	errors.push(...typeDocProblems(blocks.filter(({ language }) => language === 'js' || language === 'ts'), rootDirectory));
	return { blocks, errors };
}

function readTypeDocs(rootDirectory) {
	return typeDocFiles(rootDirectory).map(document => [document, readFileSync(join(rootDirectory, document), 'utf8')]);
}

export function collectExamples(rootDirectory, inspect = classifyMarkdown) {
	const blocks = [];
	const errors = [];
	for (const document of documentationFiles(rootDirectory)) {
		const source = readFileSync(join(rootDirectory, document), 'utf8');
		const result = inspect(source, rootDirectory, document);
		blocks.push(...result.blocks);
		errors.push(...result.errors);
	}
	if (inspect === classifyMarkdown) {
		for (const [document, source] of readTypeDocs(rootDirectory)) {
			const result = classifyTypeDocs(source, rootDirectory, document);
			blocks.push(...result.blocks);
			errors.push(...result.errors);
		}
	} else {
		const result = checkTypeDocs(readTypeDocs(rootDirectory), rootDirectory);
		blocks.push(...result.blocks);
		errors.push(...result.errors);
	}
	return { blocks, errors };
}

function main() {
	const { blocks, errors } = collectExamples(root, checkExamples);
	if (errors.length) {
		console.error('check-doc-code FAILED:');
		for (const error of errors) console.error('  x ' + error);
		process.exitCode = 1;
		return;
	}
	const classifications = {};
	for (const { classification } of blocks) {
		classifications[classification] = (classifications[classification] || 0) + 1;
	}
	console.log('check-doc-code: ' + blocks.length + ' documentation examples classified: ' +
		Object.entries(classifications).map(([name, count]) => name + '=' + count).join(', '));
}

if (isScriptEntry(import.meta.url)) main();
