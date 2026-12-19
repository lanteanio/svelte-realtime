// @ts-check
import { parse } from '@babel/parser';
import { createRequire } from 'node:module';
import { _resolveFile } from './codegen-registry.js';
import { _liveSource } from './extract-options.js';
import { _topicShape } from './extract-types.js';
import { _readCached } from './source-cache.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';

/**
 * Avoid parsing the whole importer for an RPC-only module. Scan every
 * occurrence, including markup. Escaped or ambiguous names still go to
 * the parser, which decides which bindings and calls actually match.
 * @param {string} code
 * @param {string} liveDir
 */
function mayImportStore(code, liveDir) {
	if (code.includes('\\')) return true;
	for (let i = code.indexOf('$live/'); i !== -1; i = code.indexOf('$live/', i + 6)) {
		const quote = code[i - 1];
		if (quote !== '"' && quote !== "'") return true;
		const end = code.indexOf(quote, i + 6);
		if (end === -1) return true;
		const path = code.slice(i + 6, end);
		if (!/^[\w./-]+$/.test(path)) return true;
		if (/\.shared(?:\.[jt]s)?$/.test(path)) continue;
		const live = _resolveFile(liveDir, path);
		if (!live || /\b(?:stream|channel)\b/.test(_readCached(live))) return true;
	}
	return false;
}

/**
 * A callable wrapper changes typeof, JSON serialization and store identity.
 * Instead guard only direct calls to a ctx-only import. The helper lives by
 * the import so it can check identity even inside a shadowing JS or template
 * scope. A replaced export that became a factory remains callable after HMR.
 * @param {string} code
 * @param {string} id
 * @param {string} liveDir
 * @param {string} dir
 */
export function _guardStoreCalls(code, id, liveDir, dir) {
	if (!code.includes('$live/') || !code.includes('(')) return null;
	const file = id.split('?')[0];
	if (!/\.(?:svelte|[cm]?[jt]sx?)$/.test(file)) return null;
	/** @type {any[]} */
	let programs;
	/** @type {any} */
	let template;
	try {
		if (!mayImportStore(code, liveDir)) return null;
		if (file.endsWith('.svelte') && /<script\b/.test(code)) {
			// Before the Svelte plugin, parse both script contexts and markup
			// with the application's own compiler (Svelte 4 or 5).
			const ast = createRequire(file)('svelte/compiler').parse(code);
			programs = [ast.module?.content, ast.instance?.content].filter(Boolean);
			template = ast.html;
		} else {
			// Also covers components already compiled to JavaScript.
			programs = [parse(code, { sourceType: 'module', attachComment: false,
				plugins: ['typescript', 'decorators-legacy', ...(/x$/.test(file) ? /** @type {const} */ (['jsx']) : [])]
			}).program];
		}
	} catch {
		// Leave custom preprocessor syntax and parse errors to the compiler.
		return null;
	}

	const imports = new Map();
	const helpers = new Map();
	const changes = [];
	const seen = new Set();
	const sources = new Map();
	let index = 0;
	for (const program of programs) {
		// Module imports are visible in the instance and markup. An instance
		// import must never rewrite a call in the module script.
		for (const node of program.body) {
			if (node.type !== 'ImportDeclaration' || node.importKind === 'type' || !node.source.value.startsWith('$live/')) continue;
			for (const spec of node.specifiers) {
				if (spec.importKind === 'type' || spec.type === 'ImportDefaultSpecifier') continue;
				const name = spec.imported?.name ?? spec.imported?.value;
				imports.set(spec.local.name, { name, path: node.source.value, end: node.end });
			}
		}
		if (!imports.size) continue;
		const pending = [program];
		if (template && program === programs.at(-1)) pending.push(template);
		for (const node of pending) {
			if (seen.has(node)) continue;
			seen.add(node);
			for (const value of Object.values(node)) {
				for (const child of Array.isArray(value) ? value : [value]) {
					if (typeof child?.type === 'string') pending.push(child);
				}
			}
			if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') continue;
			const callee = node.callee;
			const member = callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression';
			const binding = member ? callee.object : callee;
			if (binding.type !== 'Identifier') continue;
			const local = binding.name;
			const entry = imports.get(local);
			if (!entry || member !== (entry.name === undefined)) continue;
			const name = member ? (callee.computed ? callee.property.value : callee.property.name) : entry.name;
			if (typeof name !== 'string' || !/^\w+$/.test(name)) continue;
			const key = entry.end + '/' + local + '/' + name;
			if (!helpers.has(key)) {
				helpers.set(key, null);
				const path = entry.path.slice(6);
				if (/\.shared(?:\.[jt]s)?$/.test(path)) continue;
				if (!sources.has(path)) {
					const live = _resolveFile(liveDir, path);
					sources.set(path, live ? _liveSource(_readCached(live), dir + '/' + path.replace(/\.(?:[jt]s|mjs)$/, '')).text : null);
				}
				const text = sources.get(path);
				if (!text || !['live\\.stream', 'live\\.channel'].some(api => _topicShape(text, name, api) === 'ctx-only')) continue;
				let helper;
				do { helper = '__realtimeStore' + index++; } while (code.includes(helper));
				const read = member ? local + '.' + name : local;
				const message = realtimeErrorMessage(REALTIME_ERROR_IDS.STORE_CALLED,
					' ' + entry.path + ' exports ' + name + ' as a store. Since 0.6 a single topic parameter receives ctx. ' +
					'Read ' + read + '.current' + (member ? '' : ' or $' + local) + ' instead of calling ' + read + '(). ' +
					'For client arguments, declare the topic as (ctx, id) => ...');
				const fail = '() => { throw new TypeError(' + JSON.stringify(message).replaceAll('<', '\\u003c') + '); }';
				// Replace a namespace receiver only on the error path. Keep the
				// callee starting with an identifier for semicolon-free sources.
				const result = member ? '{ ' + name + ': ' + fail + ' }' : fail;
				const arg = helper + 'Value';
				const declaration = ';function ' + helper + '([' + arg + '] = [' + local + ']) { return ' +
					arg + ' === ' + local + ' && typeof ' + read + ' !== "function" ? ' + result + ' : ' + arg + '; }';
				changes.push({ start: entry.end, end: entry.end, text: declaration });
				helpers.set(key, helper + '([' + local + '])');
			}
			const replacement = helpers.get(key);
			if (replacement) changes.push({ start: binding.start, end: binding.end, text: replacement });
		}
	}
	if (!changes.length) return null;
	for (const { start, end, text } of changes.sort((a, b) => b.start - a.start || b.end - a.end)) {
		code = code.slice(0, start) + text + code.slice(end);
	}
	return { code, map: null };
}
