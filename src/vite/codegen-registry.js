// @ts-check
import { parse } from '@babel/parser';
import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { resolve, relative, dirname, sep, posix } from 'node:path';
import { _readCached } from './source-cache.js';
import { _canonicalLiveFile, _isTestFile, _respellUnder } from './paths.js';
import { _runtimeExports } from './hooks-exports.js';
import { _checkDeclarationOptions } from './check-options.js';
import { _readStringLiteral, _skipStringContent, _findMatchingBrace, _extractTemplatePattern, _parseArrowReturnTemplate, _warnUnsafeExports, _locate, _findInCode } from './scanner.js';
import { _extractAggregateWindows, _extractFlagDecl, _extractStreamScope, _liveSource, _exportInitializers, _forgetParsed, _unwrapTypedExpression, _liveMiddlewareInSource, _liveCallInSource } from './extract-options.js';
import { RPC_EXPORT_PATTERNS, SETUP_CALL_RE, LIVE_EXPORT_RE, STREAM_EXPORT_RE, CRON_EXPORT_RE, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE, DERIVED_EXPORT_RE, ROOM_EXPORT_RE, MULTIPLAYER_EXPORT_RE, SMOOTH_EXPORT_RE, DOC_EXPORT_RE, WEBHOOK_EXPORT_RE, WEBHOOK_INBOUND_EXPORT_RE, WEBHOOK_OUTBOUND_EXPORT_RE, CHANNEL_EXPORT_RE, EFFECT_EXPORT_RE, AGGREGATE_EXPORT_RE, FLAG_EXPORT_RE, PUBLIC_EXPORT_RE, VOLATILE_EXPORT_RE, SCOPED_EXPORT_RE, DEPRECATE_EXPORT_RE, BREAKER_EXPORT_RE } from './patterns.js';

/**
 * Parse the body of a defineTopics({...}) call, returning an array of
 * `{ name, pattern }` entries for every entry that resolves to a static
 * pattern. Entries whose values are dynamic (function references,
 * spreads, etc.) are silently skipped.
 * @param {string} body
 * @returns {Array<{ name: string, pattern: string }>}
 */
export function _parseTopicsEntries(body) {
	const entries = [];
	let i = 0;
	while (i < body.length) {
		while (i < body.length && /[\s,]/.test(body[i])) i++;
		if (i >= body.length) break;
		if (body[i] === '/' && body[i + 1] === '/') {
			while (i < body.length && body[i] !== '\n') i++;
			continue;
		}
		if (body[i] === '/' && body[i + 1] === '*') {
			i += 2;
			while (i < body.length - 1 && !(body[i] === '*' && body[i + 1] === '/')) i++;
			i += 2;
			continue;
		}
		let name = null;
		if (/[a-zA-Z_$]/.test(body[i])) {
			const start = i;
			while (i < body.length && /[\w$]/.test(body[i])) i++;
			name = body.slice(start, i);
		} else if (body[i] === '\'' || body[i] === '"') {
			const lit = _readStringLiteral(body, i);
			if (!lit) { i++; continue; }
			name = lit.value;
			i = lit.end + 1;
		} else {
			i++;
			continue;
		}
		while (i < body.length && /\s/.test(body[i])) i++;
		if (body[i] !== ':') {
			while (i < body.length && body[i] !== ',' && body[i] !== '\n') i++;
			continue;
		}
		i++;
		while (i < body.length && /\s/.test(body[i])) i++;
		if (!name || !/^[a-zA-Z_$][\w$]*$/.test(name) || name === '__patterns' || name === '__definedTopics') {
			let depth = 0;
			while (i < body.length) {
				const c = body[i];
				if (c === '\'' || c === '"' || c === '`') { i = _skipStringContent(body, i) + 1; continue; }
				if (c === '{' || c === '(' || c === '[') depth++;
				else if (c === '}' || c === ')' || c === ']') { depth--; if (depth < 0) break; }
				else if (c === ',' && depth === 0) break;
				i++;
			}
			continue;
		}
		let parsed = null;
		if (body[i] === '\'' || body[i] === '"' || body[i] === '`') {
			const lit = _extractTemplatePattern(body, i, []);
			if (lit) {
				parsed = lit;
				i = lit.end + 1;
			}
		} else {
			parsed = _parseArrowReturnTemplate(body, i);
			if (parsed) i = parsed.end + 1;
		}
		if (parsed) {
			entries.push({ name, pattern: parsed.pattern });
		} else {
			let depth = 0;
			while (i < body.length) {
				const c = body[i];
				if (c === '\'' || c === '"' || c === '`') { i = _skipStringContent(body, i) + 1; continue; }
				if (c === '{' || c === '(' || c === '[') depth++;
				else if (c === '}' || c === ')' || c === ']') { depth--; if (depth < 0) break; }
				else if (c === ',' && depth === 0) break;
				i++;
			}
		}
	}
	return entries;
}

/**
 * Find every `defineTopics({...})` call in `source` and return the union
 * of their parsed entries.
 * @param {string} source
 * @returns {Array<{ name: string, pattern: string }>}
 */
export function _extractDefineTopicsPatterns(source) {
	const all = [];
	let from = 0;
	while (from < source.length) {
		const callIdx = source.indexOf('defineTopics(', from);
		if (callIdx < 0) break;
		const openIdx = source.indexOf('{', callIdx + 13);
		if (openIdx < 0) break;
		const before = source.slice(callIdx + 13, openIdx);
		if (!/^\s*$/.test(before)) { from = callIdx + 13; continue; }
		const closeIdx = _findMatchingBrace(source, openIdx);
		if (closeIdx < 0) break;
		const body = source.slice(openIdx + 1, closeIdx);
		all.push(..._parseTopicsEntries(body));
		from = closeIdx + 1;
	}
	return all;
}

/**
 * Walk `srcDir` recursively (skipping node_modules, the live dir, and
 * dotted entries) and return paths of `.js`/`.ts` files that contain a
 * `defineTopics(` call.
 * @param {string} srcDir
 * @param {string} liveDir
 * @returns {string[]}
 */
export function _findTopicsFiles(srcDir, liveDir) {
	const results = [];
	if (!existsSync(srcDir)) return results;
	const liveResolved = liveDir;
	function walk(dir) {
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			const name = entry.name;
			if (name.startsWith('.') || name === 'node_modules') continue;
			const full = resolve(dir, name);
			if (full === liveResolved) continue;
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try { isDir = statSync(full).isDirectory(); } catch { continue; }
			}
			if (isDir) { walk(full); continue; }
			if (!/\.[jt]s$/.test(name) || name.endsWith('.d.ts') || _isTestFile(name)) continue;
			let content;
			try { content = readFileSync(full, 'utf-8'); } catch { continue; }
			if (content.includes('defineTopics(')) results.push(full);
		}
	}
	walk(srcDir);
	return results;
}

/**
 * Build the topics registry for the project: walk `srcDir` for files
 * that call `defineTopics(...)`, parse each call, and return the union
 * of patterns as both raw strings and pre-compiled regexes. Returns
 * null when no `defineTopics` call exists anywhere - callers use that
 * as the signal to skip the unregistered-topic warning entirely.
 * @param {string} srcDir
 * @param {string} liveDir
 * @returns {{ patterns: Array<{ name: string, pattern: string, regex: RegExp }> } | null}
 */
export function _buildTopicsRegistry(srcDir, liveDir) {
	const files = _findTopicsFiles(srcDir, liveDir);
	if (files.length === 0) return null;
	const seen = new Set();
	const patterns = [];
	for (const f of files) {
		let src;
		try { src = readFileSync(f, 'utf-8'); } catch { continue; }
		const entries = _extractDefineTopicsPatterns(src);
		for (const e of entries) {
			const key = e.name + '\0' + e.pattern;
			if (seen.has(key)) continue;
			seen.add(key);
			const escaped = e.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{arg\w+\\\}/g, '.+');
			patterns.push({ name: e.name, pattern: e.pattern, regex: new RegExp('^' + escaped + '$') });
		}
	}
	return { patterns };
}

/**
 * @param {string} topic
 * @param {{ patterns: Array<{ regex: RegExp }> } | null} registry
 * @returns {boolean}
 */
export function _topicIsRegistered(topic, registry) {
	if (!registry) return true;
	for (const p of registry.patterns) if (p.regex.test(topic)) return true;
	return false;
}

/**
 * Resolve a module path to a real file.
 * @param {string} liveDir
 * @param {string} modulePath
 * @returns {string | null}
 */
export function _resolveFile(liveDir, modulePath) {
	const extensions = ['.js', '.ts', '.mjs'];
	for (const ext of extensions) {
		const full = resolve(liveDir, modulePath + ext);
		// Prevent path traversal outside the live directory
		if (!_respellUnder(liveDir, full)) return null;
		if (existsSync(full)) return _canonicalLiveFile(liveDir, full);
	}
	return null;
}

// These reject a stream, so a handler they wrap carries no transform.
const RPC_ONLY_WRAPPERS = new Set(['validated', 'lock', 'idempotent', 'rateLimit']);
const FIRST_ARG_PLAN_WRAPPERS = new Set(['live', 'public', 'volatile', 'deprecate', 'pipe']);
const SECOND_ARG_PLAN_WRAPPERS = new Set(['scoped', 'gate', 'breaker']);

/**
 * Return the realtime call kind for `live(...)`, `live.<method>(...)`, or `pipe(...)`.
 * Any other call (such as a user factory) returns `null` so `policyPlan` keeps it dynamic.
 * @param {any} node
 * @returns {string | null}
 */
function liveCallKind(node) {
	if (node?.type !== 'CallExpression') return null;
	const { callee } = node;
	if (callee.type === 'Identifier') {
		return callee.name === 'live' || callee.name === 'pipe' ? callee.name : null;
	}
	if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'live') {
		return callee.computed ? callee.property.value ?? null : callee.property.name ?? null;
	}
	return null;
}

/**
 * `load`: 'static' loads this module at startup, 'dynamic' also every other
 * module that owns topics, 'owner' is loaded for such a neighbour only.
 * `required`: the module may redact or project.
 * @typedef {{ load: 'static' | 'dynamic' | 'owner', required: boolean }} PolicyPlan
 */
/** @type {Map<string, { raw: string, development: boolean, plan: PolicyPlan | null }>} Plans by live file, reused while its source is unchanged */
const _plans = new Map();
/** Stream options that decide how a publish from any module is sent. */
const POLICY_OPTIONS = new Set(['transform', 'piiRedact', 'replay']);

/** @param {any} call */
function _sensitiveStreamOptions(call) {
	if (!call?.arguments?.[2]) return false;
	const options = _policyOptions(call.arguments[2]);
	return options === null || options.includes('piiRedact') || options.includes('transform');
}

const _sensitivePolicyCalls = new Map();
/** @param {string} source @param {string} filePath */
function _policyCalls(source, filePath) {
	const cached = _sensitivePolicyCalls.get(filePath);
	if (cached?.source === source) return cached.calls;
	const calls = new Set();
	_liveCallInSource(source, filePath, 'stream', call => {
		if (_sensitiveStreamOptions(call)) calls.add(call.start);
		return false;
	});
	_sensitivePolicyCalls.delete(filePath);
	_sensitivePolicyCalls.set(filePath, { source, calls });
	if (_sensitivePolicyCalls.size > 512) _sensitivePolicyCalls.delete(_sensitivePolicyCalls.keys().next().value);
	return calls;
}

const _policyBodies = new Map();
/** @param {string} source @param {string} filePath */
function _policyBody(source, filePath) {
	const cached = _policyBodies.get(filePath);
	if (cached?.source === source) return cached.body;
	let body;
	try { body = parse(source, { sourceType: 'module', plugins: ['typescript', 'decorators-legacy'] }).program.body; }
	catch { body = null; }
	_policyBodies.delete(filePath);
	_policyBodies.set(filePath, { source, body });
	if (_policyBodies.size > 512) _policyBodies.delete(_policyBodies.keys().next().value);
	return body;
}

/** @param {any} node @param {Set<number>} calls */
function _containsSensitiveStream(node, calls) {
	if (!node || typeof node !== 'object') return false;
	if ((node.type === 'CallExpression' || node.type === 'OptionalCallExpression') && calls.has(node.start)) return true;
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			if (value.some(item => _containsSensitiveStream(item, calls))) return true;
		} else if (value && typeof value === 'object' && _containsSensitiveStream(value, calls)) return true;
	}
	return false;
}

/** @param {any} node @param {Set<string>} names @param {Set<string>} [shadowed] */
function _references(node, names, shadowed = new Set()) {
	if (!node || typeof node !== 'object') return;
	if (node.type === 'Identifier') { if (!shadowed.has(node.name)) names.add(node.name); return; }
	if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ObjectMethod' || node.type === 'ClassMethod' || node.type === 'ClassPrivateMethod') {
		const local = new Set(shadowed);
		_bindingNames(node.id, local);
		for (const param of node.params) _bindingNames(param, local);
		_references(node.body, names, local);
		return;
	}
	if (node.type === 'BlockStatement') {
		const local = new Set(shadowed);
		for (const item of node.body) {
			const declaration = item.type === 'ExportNamedDeclaration' ? item.declaration : item;
			if (declaration?.type === 'VariableDeclaration') for (const variable of declaration.declarations) _bindingNames(variable.id, local);
			if (declaration?.type === 'FunctionDeclaration' || declaration?.type === 'ClassDeclaration') _bindingNames(declaration.id, local);
		}
		for (const item of node.body) _references(item, names, local);
		return;
	}
	if (node.type === 'CatchClause') {
		const local = new Set(shadowed);
		_bindingNames(node.param, local);
		_references(node.body, names, local);
		return;
	}
	if (node.type === 'ForOfStatement' || node.type === 'ForInStatement' || node.type === 'ForStatement') {
		const local = new Set(shadowed);
		const binding = node.type === 'ForStatement' ? node.init : node.left;
		if (binding?.type === 'VariableDeclaration') for (const item of binding.declarations) _bindingNames(item.id, local);
		if (node.type === 'ForStatement') {
			_references(node.init, names, local);
			_references(node.test, names, local);
			_references(node.update, names, local);
		} else _references(node.right, names, shadowed);
		_references(node.body, names, local);
		return;
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === 'id' || key === 'params' || (key === 'key' && !node.computed)) continue;
		if (Array.isArray(value)) for (const item of value) _references(item, names, shadowed);
		else if (value && typeof value === 'object') _references(value, names, shadowed);
	}
}

/** @param {any} pattern @param {Set<string>} names */
function _bindingNames(pattern, names) {
	if (pattern?.type === 'Identifier') names.add(pattern.name);
	else if (pattern?.type === 'AssignmentPattern' || pattern?.type === 'RestElement') _bindingNames(pattern.left ?? pattern.argument, names);
	else if (pattern?.type === 'ObjectPattern') for (const item of pattern.properties) _bindingNames(item.value ?? item.argument, names);
	else if (pattern?.type === 'ArrayPattern') for (const item of pattern.elements) _bindingNames(item, names);
}

/** @param {any[]} body */
function _retainedBindings(body) {
	const bindings = new Map();
	const exported = new Set();
	for (const statement of body) {
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type === 'VariableDeclaration') for (const item of declaration.declarations) {
			const names = new Set();
			_bindingNames(item.id, names);
			for (const name of names) bindings.set(name, item.init);
		}
		if (declaration?.type === 'FunctionDeclaration' && declaration.id) bindings.set(declaration.id.name, declaration.body);
		if (statement.type === 'ExportDefaultDeclaration') {
			_references(statement.declaration, exported);
			continue;
		}
		if (statement.type !== 'ExportNamedDeclaration' || statement.source) continue;
		for (const specifier of statement.specifiers) if (specifier.local?.name) exported.add(specifier.local.name);
		if (declaration?.type === 'VariableDeclaration') for (const item of declaration.declarations) _bindingNames(item.id, exported);
	}
	const pending = [...exported];
	while (pending.length) {
		const init = bindings.get(pending.pop());
		if (!init) continue;
		const references = new Set();
		_references(init, references);
		for (const name of references) if (!exported.has(name)) { exported.add(name); if (bindings.has(name)) pending.push(name); }
	}
	return exported;
}

/** A bare policy declaration can be removed by the server bundler. */
function _discardedRedaction(source, filePath) {
	if (!source.includes('stream')) return false;
	const body = _policyBody(source, filePath);
	if (!body) return false;
	const calls = _policyCalls(source, filePath);
	if (!calls.size) return false;
	const exported = _retainedBindings(body);
	for (const statement of body) {
		if (statement.type === 'ExpressionStatement' && _containsSensitiveStream(statement.expression, calls)) return true;
		if (statement.type !== 'VariableDeclaration') {
			if (statement.type !== 'ExportNamedDeclaration' && statement.type !== 'ExportDefaultDeclaration' && statement.type !== 'FunctionDeclaration' && statement.type !== 'ClassDeclaration' && _containsSensitiveStream(statement, calls)) return true;
			continue;
		}
		for (const item of statement.declarations) {
			const names = new Set();
			_bindingNames(item.id, names);
			if (names.size && [...names].every(name => exported.has(name))) continue;
			const init = _unwrapTypedExpression(item.init);
			if (_containsSensitiveStream(init, calls)) return true;
		}
	}
	return false;
}

/** @param {string} filePath @param {string} specifier */
function _relativePolicyImport(filePath, specifier) {
	const base = resolve(dirname(filePath), specifier);
	return [base, base + '.js', base + '.ts', resolve(base, 'index.js'), resolve(base, 'index.ts')].find(path => existsSync(path) && statSync(path).isFile()) ?? null;
}

/** @param {string} liveDir */
export function _needsPolicyImportResolution(liveDir) {
	const seen = new Set();
	const inspect = filePath => {
		if (seen.has(filePath)) return false;
		seen.add(filePath);
		const source = _readCached(filePath);
		if (!source.includes('import') && !source.includes('from')) return false;
		const body = _policyBody(source, filePath);
		if (!body) return false;
		for (const statement of body) {
			const specifier = statement.type === 'ImportDeclaration' || statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportAllDeclaration' ? statement.source?.value : null;
			if (!specifier || specifier === 'svelte-realtime/server') continue;
			if (!specifier.startsWith('.')) return true;
			const target = _relativePolicyImport(filePath, specifier);
			if (target && inspect(target)) return true;
		}
		return false;
	};
	return _findLiveFiles(liveDir).some(inspect);
}

/** Resolve local aliases with the same resolver used by the server build.
 * @param {string} liveDir
 * @param {(specifier: string, importer: string) => Promise<string | null>} resolveImport
 */
export async function _resolvePolicyImports(liveDir, resolveImport) {
	const paths = new Map();
	const seen = new Set();
	const inspect = async filePath => {
		if (seen.has(filePath)) return;
		seen.add(filePath);
		const body = _policyBody(_readCached(filePath), filePath);
		if (!body) return;
		for (const statement of body) {
			const specifier = statement.type === 'ImportDeclaration' || statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportAllDeclaration' ? statement.source?.value : null;
			if (!specifier || specifier === 'svelte-realtime/server') continue;
			const target = specifier.startsWith('.') ? _relativePolicyImport(filePath, specifier) : await resolveImport(specifier, filePath);
			if (!target || !/\.(?:m?[jt]s)$/.test(target) || !existsSync(target) || !statSync(target).isFile() || target.split(sep).includes('node_modules')) continue;
			paths.set(`${filePath}\0${specifier}`, target);
			await inspect(target);
		}
	};
	for (const file of _findLiveFiles(liveDir)) await inspect(file);
	return paths;
}

/** A policy hidden in a live file or a local dependency must load before publishing. */
function _hiddenRedaction(source, filePath, liveDir, watch, resolvedImports, seen = new Set()) {
	if (seen.has(filePath)) return false;
	seen.add(filePath);
	if (!source.includes('stream') && !source.includes('import') && !source.includes('from')) return false;
	if (_discardedRedaction(source, filePath)) throw new Error(`[svelte-realtime] ${relative(resolve(liveDir, '../..'), filePath).replace(/\\/g, '/')} declares a piiRedact stream without a direct export. The build would discard its policy; export the live.stream(...) declaration.`);
	const body = _policyBody(source, filePath);
	if (!body) return source.includes('stream');
	let found = _policyCalls(source, filePath).size > 0;
	const retained = _retainedBindings(body);
	for (const statement of body) {
		const specifier = statement.type === 'ImportDeclaration' || statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportAllDeclaration' ? statement.source?.value : null;
		if (!specifier) continue;
		if (specifier === 'svelte-realtime/server') continue;
		const target = resolvedImports.get(`${filePath}\0${specifier}`) ?? (specifier.startsWith('.') ? _relativePolicyImport(filePath, specifier) : null);
		if (!target) {
			if (statement.type !== 'ImportDeclaration' || !statement.specifiers.length || statement.specifiers.some(item => retained.has(item.local.name))) found = true;
			continue;
		}
		watch(target);
		if (_hiddenRedaction(_readCached(target), target, liveDir, watch, resolvedImports, seen)) found = true;
	}
	return found;
}

/**
 * An exported handler may be an imported stream, an alias or the result of a
 * factory. Only leave one lazy when the syntax proves it cannot carry a
 * stream policy. A policy on a topic function also needs the other topic owners
 * loaded, so it does not claim the names of a neighbouring stream or channel.
 * @param {string} source
 * @param {string} scan
 * @param {boolean} development
 * @returns {PolicyPlan | null}
 */
function policyPlan(source, scan, development) {
	const names = new Set();
	for (const form of [LIVE_EXPORT_RE, PUBLIC_EXPORT_RE, VOLATILE_EXPORT_RE, DEPRECATE_EXPORT_RE, SCOPED_EXPORT_RE, BREAKER_EXPORT_RE, STREAM_EXPORT_RE, CHANNEL_EXPORT_RE]) {
		form.lastIndex = 0;
		for (const match of scan.matchAll(form)) names.add(match[1]);
	}
	/** @type {PolicyPlan | null} */
	let plan = [ROOM_EXPORT_RE, MULTIPLAYER_EXPORT_RE].some(form => scan.search(form) !== -1) ? { load: 'owner', required: false } : null;
	if (!names.size) return plan;
	/** @type {PolicyPlan} */
	const unknown = { load: 'dynamic', required: true };
	const initializers = _exportInitializers(source);
	// HMR loads the edited file separately and restores the previous
	// handlers on failure. A save that cannot be read must not stop every
	// other file from publishing. A build needs all of them.
	if (!initializers) return development ? null : unknown;
	for (const [name, init] of initializers) {
		if (!names.delete(name)) continue;
		// Inspect the declaration under inline wrappers too. A plain wrapped
		// stream should stay as lazy as the equivalent direct declaration.
		// A factory, alias or spread still needs startup evaluation.
		let call = init;
		let sawStreamWrapper = false;
		for (;;) {
			if (call?.type !== 'CallExpression' || call.arguments.some(arg => arg.type === 'SpreadElement')) return unknown;
			const kind = liveCallKind(call);
			if (kind === null) return unknown;
			if (RPC_ONLY_WRAPPERS.has(kind)) {
				if (sawStreamWrapper) return unknown;
				break;
			}
			if (kind === 'stream' || kind === 'channel') {
				const [topic, , options] = call.arguments;
				const policies = kind === 'channel' || !options ? [] : _policyOptions(options);
				const required = policies === null || policies.some(key => key !== 'replay');
				const load = policies?.length === 0 ? 'owner' : topic?.type === 'StringLiteral' ? 'static' : 'dynamic';
				plan = {
					load: plan === null || load === 'dynamic' || plan.load === 'owner' ? load : plan.load,
					required: required || !!plan?.required
				};
				break;
			}
			const isFirst = FIRST_ARG_PLAN_WRAPPERS.has(kind);
			const isSecond = SECOND_ARG_PLAN_WRAPPERS.has(kind);
			if (!isFirst && !isSecond) return unknown;
			if (kind === 'pipe' || kind === 'gate') sawStreamWrapper = true;
			const inner = _unwrapTypedExpression(call.arguments[isSecond ? 1 : 0]);
			if (inner?.type === 'CallExpression') {
				call = inner;
				continue;
			}
			if (!sawStreamWrapper && (inner?.type === 'ArrowFunctionExpression' || inner?.type === 'FunctionExpression')) break;
			return unknown;
		}
	}
	return names.size ? unknown : plan;
}

/**
 * The policies in the options of a stream, or null when they cannot be read.
 * @param {any} options
 * @returns {string[] | null}
 */
function _policyOptions(options) {
	if (options.type !== 'ObjectExpression') return null;
	const found = [];
	for (const property of options.properties) {
		if (property.type === 'SpreadElement' || property.computed) return null;
		const key = property.key.type === 'Identifier' ? property.key.name : property.key.type === 'StringLiteral' ? property.key.value : null;
		if (key === null || key === '__proto__') return null;
		if (POLICY_OPTIONS.has(key) && !(property.value?.type === 'BooleanLiteral' && !property.value.value)) found.push(key);
	}
	return found;
}

/**
 * Generate the registry module that imports all live functions.
 * @param {string} liveDir
 * @param {string} dir
 * @param {boolean} [development]
 * @param {(file: string) => void} [watch]
 * @param {Map<string, string>} [resolvedImports]
 * @returns {string}
 */
export function _generateRegistry(liveDir, dir, topicsRegistry, development = false, watch = () => {}, resolvedImports = new Map()) {
	if (!existsSync(liveDir)) return '// No live modules found\n';

	const files = _findLiveFiles(liveDir);
	/** @type {Set<string>} */
	const hooks = new Set();
	/** @type {string[]} */
	const lines = [];
	/** @param {string} hook @param {string} path @param {string | null} value @param {string} [guardPath] */
	function register(hook, path, value, guardPath) {
		hooks.add(hook);
		const args = [JSON.stringify(path)];
		if (value !== null) args.push(value);
		if (guardPath !== undefined) args.push(JSON.stringify(guardPath));
		lines.push(`${hook}(${args.join(', ')});`);
	}

	// Vite can replace an SSR module when the optimizer discovers a dependency.
	// Keep the first schedule and topic, and call the current export on each tick.
	if (development && files.length) lines.push(
		`const __devCron = load => __L(async () => {`,
		`  const initial = await load();`,
		`  if (typeof initial !== 'function') return initial;`,
		`  let current = initial;`,
		`  return Object.assign(async function(ctx) {`,
		`    try { const next = await load(); if (typeof next === 'function') current = next; }`,
		`    catch { /* A broken edit keeps the previously registered callback. */ }`,
		`    return current.call(this, ctx);`,
		`  }, { __cronParsed: initial.__cronParsed, __cronTopic: initial.__cronTopic });`,
		`});`
	);

	/** @type {Set<string>} */
	const seenTopics = new Set();
	/** @type {Set<string>} Track already-warned (file:topic) pairs to avoid duplicates */
	const warnedUnregistered = new Set();
	/**
	 * @param {string} topic
	 * @param {string} relPath
	 * @param {string} apiName
	 */
	const _maybeWarnUnregistered = (topic, relPath, apiName) => {
		if (!topicsRegistry) return;
		if (_topicIsRegistered(topic, topicsRegistry)) return;
		const k = relPath + '\0' + topic;
		if (warnedUnregistered.has(k)) return;
		warnedUnregistered.add(k);
		console.warn(
			`[svelte-realtime] ${dir}/${relPath}: ${apiName} topic '${topic}' is not in your TOPICS registry. ` +
			`Either add it to defineTopics({...}) or call TOPICS.<name>(...) instead of passing a string literal.\n` +
			`  See: https://svti.me/topics`
		);
	};

	const modules = files.map(filePath => {
		const file = relative(liveDir, filePath).replace(/\\/g, '/');
		const rel = file.replace(/\.[jt]s$/, '');
		const raw = _readCached(filePath);
		if (_discardedRedaction(raw, filePath)) throw new Error(`[svelte-realtime] ${dir}/${file} declares a piiRedact stream without a direct export. The build would discard its policy; export the live.stream(...) declaration.`);
		if (!development) _checkDeclarationOptions(raw, filePath, `${dir}/${file}`);
		const { scan, text: source } = _liveSource(raw, `${dir}/${rel}`);
		let known = _plans.get(filePath);
		if (known?.raw !== raw || known.development !== development) {
			known = { raw, development, plan: policyPlan(raw, scan, development) };
			_plans.set(filePath, known);
		}
		const hidden = _hiddenRedaction(raw, filePath, liveDir, watch, resolvedImports);
		const plan = known.plan?.required || !hidden ? known.plan : { load: 'dynamic', required: true };
		return { filePath, rel, scan, source, plan, middlewareCall: _liveMiddlewareInSource(raw, `${dir}/${file}`) };
	});
	_forgetParsed();
	const dynamic = modules.some(mod => mod.plan?.load === 'dynamic');
	for (const { filePath, rel, scan, source, plan, middlewareCall } of modules) {
		const normalizedPath = filePath.split(sep).join(posix.sep);
		const _importPath = JSON.stringify(normalizedPath);
		const policy = plan !== null && (dynamic || plan.load !== 'owner');
		/** @param {string} name */
		const _lazy = (name) => `__L(() => import(${_importPath}).then(m => m.${name}))`;
		// A cached development registry can run before Vite clears its SSR
		// graph, after an unlink has already completed. Omit only absent files;
		// a present module whose import fails must still fail as a load error.
		if (development) lines.push(`if (__present(${_importPath})) {`);
		// It loads once init of the app has ended, because it may use what init prepares.
		if (policy) {
			hooks.add('__registerStreamPolicy');
			lines.push(`__registerStreamPolicy(() => import(${_importPath}), ${plan.required}, ${JSON.stringify(`${dir}/${relative(liveDir, filePath).replace(/\\/g, '/')}`)}${development ? ', ' + JSON.stringify(rel) : ''});`);
		}

		// What such a file sets up counts for every call, so it loads before the
		// first one. If a file with middleware fails to load, calls are refused.
		// A mention in a comment only loads the file earlier.
		const setup = _findInCode(SETUP_CALL_RE, source);
		if (setup.length > 0 || middlewareCall) {
			const middleware = middlewareCall || setup.some(({ text, code }) => code && /\bmiddleware\b/.test(text));
			register('__registerSetup', rel, `__L(() => import(${_importPath}).then(() => null)), ${middleware}`);
		}

		const firstLine = lines.length;

		// Register live() exports
		/** @type {Set<string>} */
		const registered = new Set();
		let match;
		for (const re of RPC_EXPORT_PATTERNS) {
			re.lastIndex = 0;
			while ((match = re.exec(scan)) !== null) {
				const name = match[1];
				if (!/^\w+$/.test(name)) continue;
				if (registered.has(name)) continue;
				registered.add(name);
				register('__register', rel + '/' + name, _lazy(name));
			}
		}

		// Register live.stream() exports
		STREAM_EXPORT_RE.lastIndex = 0;
		while ((match = STREAM_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			register('__register', rel + '/' + name, _lazy(name));

			// Check for duplicate stream topics
			const topicPattern = new RegExp(
				`export\\s+const\\s+${name}\\s*=\\s*live\\.stream\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]`
			);
			const topicMatch = _locate(topicPattern, source);
			if (topicMatch) {
				const topic = topicMatch[1];
				if (topic.startsWith('__')) {
					throw new Error(
						`[svelte-realtime] ${dir}/${rel} uses reserved topic '${topic}' - topics starting with __ are reserved for internal use\n  See: https://svti.me/streams`
					);
				}
				if (topic.startsWith('@t/') || topic.startsWith('@s/')) {
					throw new Error(
						`[svelte-realtime] ${dir}/${rel} uses reserved topic '${topic}' - topics starting with @t/ or @s/ are reserved for framework namespaces\n  See: https://svti.me/streams`
					);
				}
				const streamScope = _extractStreamScope(source, name);
				const seenKey = streamScope === 'shared' ? '@s/' + topic : topic;
				if (seenTopics.has(seenKey)) {
					throw new Error(
						`[svelte-realtime] Duplicate stream topic '${topic}' in ${dir}/${rel} - each topic must be unique across all modules\n  See: https://svti.me/streams`
					);
				}
				seenTopics.add(seenKey);
				_maybeWarnUnregistered(topic, rel, 'live.stream');
			}
		}

		// Register live.binary() exports
		BINARY_EXPORT_RE.lastIndex = 0;
		while ((match = BINARY_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__register', rel + '/' + name, _lazy(name));
			}
		}

		// Register live.upload() exports
		UPLOAD_EXPORT_RE.lastIndex = 0;
		while ((match = UPLOAD_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__register', rel + '/' + name, _lazy(name));
			}
		}

		// Register cron jobs
		CRON_EXPORT_RE.lastIndex = 0;
		while ((match = CRON_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			const loader = development
				? `__devCron(() => import(${_importPath}).then(m => m.${name}))`
				: _lazy(name);
			register('__registerCron', rel + '/' + name, loader);
		}

		// Register live.derived() exports
		DERIVED_EXPORT_RE.lastIndex = 0;
		while ((match = DERIVED_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__register', rel + '/' + name, _lazy(name));
				register('__registerDerived', rel + '/' + name, _lazy(name));
			}
		}

		// Register live.smooth() exports - the command and sync send paths
		// resolve lazily to the export's attached handlers.
		SMOOTH_EXPORT_RE.lastIndex = 0;
		while ((match = SMOOTH_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				const importPath = JSON.stringify(normalizedPath);
				register('__register', rel + '/' + name + '/__smooth/command', `__L(() => import(${importPath}).then(m => m.${name}.__smoothCommand))`, rel);
				register('__register', rel + '/' + name + '/__smooth/sync', `__L(() => import(${importPath}).then(m => m.${name}.__smoothSync))`, rel);
				register('__register', rel + '/' + name + '/__smooth/center', `__L(() => import(${importPath}).then(m => m.${name}.__smoothCenter))`, rel);
				register('__register', rel + '/' + name + '/__smooth/action', `__L(() => import(${importPath}).then(m => m.${name}.__smoothAction))`, rel);
				register('__register', rel + '/' + name + '/__smooth/shoot', `__L(() => import(${importPath}).then(m => m.${name}.__smoothShoot))`, rel);
				register('__register', rel + '/' + name + '/__smooth/leave', `__L(() => import(${importPath}).then(m => m.${name}.__smoothLeave))`, rel);
			}
		}

		// Register CRDT document exports - the sync, update, and close send
		// paths resolve lazily to the export's attached handlers.
		DOC_EXPORT_RE.lastIndex = 0;
		while ((match = DOC_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				const importPath = JSON.stringify(normalizedPath);
				register('__register', rel + '/' + name + '/__doc/sync', `__L(() => import(${importPath}).then(m => m.${name}.__docSync))`, rel);
				register('__register', rel + '/' + name + '/__doc/update', `__L(() => import(${importPath}).then(m => m.${name}.__docUpdate))`, rel);
				register('__register', rel + '/' + name + '/__doc/close', `__L(() => import(${importPath}).then(m => m.${name}.__docClose))`, rel);
			}
		}

		// Register live.multiplayer() exports - a multiplayer export reuses the
		// room sub-streams at runtime, so it registers the same
		// __data/__presence/__cursors paths plus its scoped actions lazily.
		// Running before the room loop and marking the name means the room loop
		// (which guards on registered) skips it - never double-registered.
		MULTIPLAYER_EXPORT_RE.lastIndex = 0;
		while ((match = MULTIPLAYER_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				const importPath = JSON.stringify(normalizedPath);
				register('__register', rel + '/' + name + '/__data', `__L(() => import(${importPath}).then(m => m.${name}.__dataStream))`, rel);
				register('__register', rel + '/' + name + '/__presence', `__L(() => import(${importPath}).then(m => m.${name}.__presenceStream))`, rel);
				register('__register', rel + '/' + name + '/__owner', `__L(() => import(${importPath}).then(m => m.${name}.__ownerStream))`, rel);
				register('__register', rel + '/' + name + '/__cursors', `__L(() => import(${importPath}).then(m => m.${name}.__cursorStream))`, rel);
				register('__register', rel + '/' + name + '/__cursor/move', `__L(() => import(${importPath}).then(m => m.${name}.__cursorMove))`, rel);
				register('__register', rel + '/' + name + '/__cursor/reportViewport', `__L(() => import(${importPath}).then(m => m.${name}.__cursorReportViewport))`, rel);
				register('__register', rel + '/' + name + '/__presence/update', `__L(() => import(${importPath}).then(m => m.${name}.__presenceUpdate))`, rel);
				register('__register', rel + '/' + name + '/__reactions', `__L(() => import(${importPath}).then(m => m.${name}.__reactionStream))`, rel);
				register('__register', rel + '/' + name + '/__reaction/emit', `__L(() => import(${importPath}).then(m => m.${name}.__reactionEmit))`, rel);
				register('__registerRoomActions', rel + '/' + name, _lazy(name));
			}
		}

		// Register live.room() exports - register sub-streams and actions lazily
		ROOM_EXPORT_RE.lastIndex = 0;
		while ((match = ROOM_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				const importPath = JSON.stringify(normalizedPath);
				// Register the data stream - inherit file-level guard via explicit module path
				register('__register', rel + '/' + name + '/__data', `__L(() => import(${importPath}).then(m => m.${name}.__dataStream))`, rel);
				// Register presence stream if present
				register('__register', rel + '/' + name + '/__presence', `__L(() => import(${importPath}).then(m => m.${name}.__presenceStream))`, rel);
				// Register owner stream if present
				register('__register', rel + '/' + name + '/__owner', `__L(() => import(${importPath}).then(m => m.${name}.__ownerStream))`, rel);
				// Register cursor stream if present
				register('__register', rel + '/' + name + '/__cursors', `__L(() => import(${importPath}).then(m => m.${name}.__cursorStream))`, rel);
				// Register the enumeration stream + one-shot snapshot if the room opted
				// in (resolves to undefined and is never subscribed for a plain room).
				register('__register', rel + '/' + name + '/__rooms', `__L(() => import(${importPath}).then(m => m.${name}.__roomsStream))`, rel);
				register('__register', rel + '/' + name + '/__roomsSync', `__L(() => import(${importPath}).then(m => m.${name}.__roomsSync))`, rel);
				// Register actions (deferred - resolved on first RPC or cron tick)
				register('__registerRoomActions', rel + '/' + name, _lazy(name));
			}
		}

		// Inbound webhooks (flat live.webhook + live.webhooks.inbound) are
		// server-only manual handlers: no client stub AND no server-side
		// registration (the app calls handler.handle(req) itself).
		for (const re of [WEBHOOK_EXPORT_RE, WEBHOOK_INBOUND_EXPORT_RE]) {
			re.lastIndex = 0;
			while ((match = re.exec(scan)) !== null) {
				registered.add(match[1]);
			}
		}

		// Outbound webhooks ARE registered server-side (they watch source topics
		// and fire on publish, like effects); still no client stub.
		WEBHOOK_OUTBOUND_EXPORT_RE.lastIndex = 0;
		while ((match = WEBHOOK_OUTBOUND_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__registerWebhookOut', rel + '/' + name, _lazy(name));
			}
		}

		// Register live.channel() exports (treated like streams)
		CHANNEL_EXPORT_RE.lastIndex = 0;
		while ((match = CHANNEL_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__register', rel + '/' + name, _lazy(name));
			}
			const channelTopicPattern = new RegExp(
				`export\\s+const\\s+${name}\\s*=\\s*live\\.channel\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]`
			);
			const channelTopicMatch = _locate(channelTopicPattern, source);
			if (channelTopicMatch) {
				_maybeWarnUnregistered(channelTopicMatch[1], rel, 'live.channel');
			}
		}

		// Register live.effect() exports
		EFFECT_EXPORT_RE.lastIndex = 0;
		while ((match = EFFECT_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__registerEffect', rel + '/' + name, _lazy(name));
			}
		}

		// Register live.aggregate() exports
		AGGREGATE_EXPORT_RE.lastIndex = 0;
		while ((match = AGGREGATE_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				const windowKeys = _extractAggregateWindows(source, name);
				if (windowKeys && windowKeys.length > 0) {
					// Windowed: register the watcher under the export's path
					// (the watcher fans events to all windows on event); then
					// register one stream path per window so clients can
					// subscribe to per-window output topics. The per-window
					// stream functions live on the root export as
					// `__windowStreams[windowName]`.
					const importPath = JSON.stringify(normalizedPath);
					register('__registerAggregate', rel + '/' + name, _lazy(name));
					for (const wn of windowKeys) {
						register('__register', rel + '/' + name + '/__window/' + wn, `__L(() => import(${importPath}).then(m => m.${name}.__windowStreams[${JSON.stringify(wn)}]))`, rel);
					}
				} else {
					register('__register', rel + '/' + name, _lazy(name));
					register('__registerAggregate', rel + '/' + name, _lazy(name));
				}
			}
		}

		// Register live.flag() exports. The stream registration stays lazy (the
		// flag module is imported on first subscribe), but the refresh watcher
		// is installed eagerly via __registerFlag at registry-module load - the
		// same lifecycle that activates live.effect watchers - so a server-side
		// .get() reflects cluster-latest sets from boot without waiting for the
		// flag module's first local import.
		FLAG_EXPORT_RE.lastIndex = 0;
		while ((match = FLAG_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (!registered.has(name)) {
				registered.add(name);
				register('__register', rel + '/' + name, _lazy(name));
				const decl = _extractFlagDecl(source, name);
				if (decl?.scope === 'shared') {
					register('__registerFlag', decl.topic, `${decl.initialArg ?? 'undefined'}, { scope: 'shared' }`);
				} else if (decl) register('__registerFlag', decl.topic, decl.initialArg);
			}
		}

		// Warn about exports with non-path-safe names (pass registered to avoid
		// double-warning for names already handled above)
		_warnUnsafeExports(scan, `${dir}/${rel}`, registered);
		// Whether the module has a guard is known when it is loaded, however the
		// export is written. The guard goes first, so no handler is registered
		// without it. A build leaves out modules nobody can call.
		if (development || lines.slice(firstLine).some(line => /^__register(?:RoomActions)?\(/.test(line))) {
			hooks.add('__registerGuard');
			lines.splice(firstLine, 0, `__registerGuard(${JSON.stringify(rel)}, __L(() => import(${_importPath}).then(__G)));`);
		}
		if (development) lines.push('}');
	}

	const header = [];
	if (hooks.size) {
		header.push(`import { ${[...hooks].join(', ')} } from 'svelte-realtime/server';`);
		header.push('const __L = fn => (fn.__lazy = true, fn);');
		// null for an export that is no function, undefined for no export.
		if (hooks.has('__registerGuard')) header.push("const __G = module => '_guard' in module ? (typeof module._guard === 'function' ? module._guard : null) : undefined;");
		header.push('');
	}
	if (!development) return [...header, ...lines].join('\n') + '\n';

	// A runnable SSR environment clears every evaluated module on a route
	// reload, even when the registry is not an affected entry point. Rebind
	// the native handlers before the next request resolves fresh modules.
	return [
		"import { statSync as __statSync } from 'node:fs';",
		"import { _prepareHmr, _restoreHmr } from 'svelte-realtime/server';",
		...header,
		"const __present = file => { try { __statSync(file); return true; } catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false; throw error; } };",
		'const __registerAll = () => {', ...lines, '};',
		'__registerAll();',
		"if (import.meta.hot) import.meta.hot.on('vite:beforeFullReload', () => { const previous = _prepareHmr(); try { __registerAll(); } catch (error) { _restoreHmr(previous); throw error; } });"
	].join('\n') + '\n';
}

/**
 * Find all live modules, the .js and .ts files in the live directory. A module
 * is known by its path without the extension, and so is its guard. Of two
 * files with one path a page would get the functions of one and the server the
 * guard of the other, so nothing is generated until one of them is gone.
 * @param {string} liveDir
 * @returns {string[]}
 */
export function _findLiveFiles(liveDir) {
	const files = _walkLiveFiles(liveDir);
	/** @type {Map<string, string>} */
	const names = new Map();
	/** @type {string[]} */
	const twins = [];
	for (const file of files) {
		const name = relative(liveDir, file).replace(/\\/g, '/').replace(/\.[jt]s$/, '');
		const other = names.get(name);
		if (other) twins.push(`  ${other} and ${file}`);
		else names.set(name, file);
	}
	if (twins.length > 0) {
		throw new Error(
			`[svelte-realtime] Two files for one live module:\n${twins.join('\n')}\n` +
			'  A _guard protects the module of its name, so only one file can have the name. Merge the two, rename one, or delete it if it is compiled output.\n' +
			'  See: https://svti.me/guard'
		);
	}
	return files;
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function _walkLiveFiles(dir) {
	/** @type {string[]} */
	const results = [];
	if (!existsSync(dir)) return results;

	for (const item of readdirSync(dir, { withFileTypes: true })) {
		const entry = item.name;
		const full = resolve(dir, entry);
		if (item.isDirectory() || (item.isSymbolicLink() && statSync(full).isDirectory())) {
			results.push(..._walkLiveFiles(full));
		} else if (/\.[jt]s$/.test(entry) && !entry.endsWith('.d.ts') && !_isTestFile(entry) && !/\.shared\.[jt]s$/.test(entry)) {
			results.push(full);
		}
	}

	return results;
}

/**
 * Check that src/hooks.ws.{js,ts,mjs} exports the routing and cleanup handlers.
 * Warns at build/dev startup if the file is missing or misconfigured.
 * @param {string} root
 * @param {string} liveDir
 * @param {string} dir
 */
export function _checkHooksFile(root, liveDir, dir) {
	const files = _findLiveFiles(liveDir);
	if (files.length === 0) return;

	const hooksPath = resolve(root, 'src/hooks.ws');
	// Match the extension set the adapter discovers (js, ts, mjs) so a project
	// using hooks.ws.mjs is not falsely told its hooks file is missing.
	const found = ['.js', '.ts', '.mjs']
		.map((ext) => hooksPath + ext)
		.find((p) => existsSync(p)) || null;

	if (!found) {
		console.warn(
			`[svelte-realtime] Found live modules in ${dir}/ but no src/hooks.ws.js - ` +
			`WebSocket RPC will not work without it.\n` +
			`  Create src/hooks.ws.js with at minimum:\n` +
			`    import { realtime } from 'svelte-realtime/server';\n` +
			`    export const { init, open, message, close, unsubscribe, shutdown } = realtime();\n` +
			`    export function upgrade() { return {}; }\n` +
			`  See: https://svti.me/hooks`
		);
		return;
	}

	let source;
	try { source = readFileSync(found, 'utf-8'); } catch { return; }

	const arming = { verified: false, parsed: false };
	const exports = _runtimeExports(source, found, arming, files);
	if (!arming.parsed) return;
	const name = 'src/hooks.ws' + (found.match(/\.(?:js|ts|mjs)$/)?.[0] || '.js');
	const armWarning = arming.verified ? '' :
		`  Cannot verify that the exported hooks arm strict wire-subscribe authorization.\n` +
		`  Export init from realtime() to arm strict wire-subscribe authorization.\n` +
		`  Clients can connect and subscribe while setup awaits. Call hooks.init(ctx) first or export open from the same hook set.\n` +
		`    const hooks = realtime();\n` +
		`    export async function init(ctx) { await hooks.init(ctx); await setup(ctx); }\n`;
	if (exports === null) {
		if (armWarning) console.warn(`[svelte-realtime] ${name} re-exports its hooks.\n${armWarning}  See: https://svti.me/hooks`);
		return;
	}
	if (!exports.has('message')) {
		const needed = ['init', 'open', 'message', 'close', 'unsubscribe'].filter(handler => !exports.has(handler));
		console.warn(
			`[svelte-realtime] ${name} exists but does not export a \`message\` handler - ` +
			`WebSocket RPC calls from ${dir}/ will go unhandled.\n` +
			`  Import realtime from 'svelte-realtime/server' as a named import.\n` +
			`  Add: export const { ${needed.join(', ')} } = realtime();\n` +
			armWarning +
			`  See: https://svti.me/hooks`
		);
		return;
	}
	const missing = ['unsubscribe', 'close'].filter(handler => !exports.has(handler));
	if (missing.length) {
		const consequences = missing.map(handler => handler === 'unsubscribe'
			? 'Without unsubscribe, stream bookkeeping stays until the socket closes.'
			: 'Without close, connection state remains after disconnect.');
		console.warn(
			`[svelte-realtime] ${name} exports message but is missing ${missing.join(' and ')}.\n` +
			`  ${consequences.join(' ')}\n` +
			`  Add: export { ${missing.join(', ')} } from 'svelte-realtime/server';\n` +
			armWarning +
			`  See: https://svti.me/hooks`
		);
	} else if (armWarning) {
		console.warn(`[svelte-realtime] ${name} exports message without a verified Realtime arming hook.\n${armWarning}  See: https://svti.me/hooks`);
	}
}
