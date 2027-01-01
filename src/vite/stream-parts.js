// @ts-check
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import { fileURLToPath } from 'node:url';
import { VIRTUAL_PREFIX } from './constants.js';

// Some methods of a stream need code that most pages never run. A build puts
// that code on exactly the pages that can call the method: every browser
// module that names one gets an import which adds the part to the stream
// client before the module itself runs. Development and test runs keep the
// whole client, and so does a build in which the helper below did not run.

/** Names that need a part, as an app writes them on a stream. */
const PARTS = {
	edits: ['mutate', 'createOptimistic'],
	forms: ['with', 'createOptimistic'],
	optimistic: ['optimistic'],
	paging: ['loadMore'],
	undo: ['enableHistory', 'undo', 'redo', 'pauseHistory', 'resumeHistory'],
	hydrate: ['hydrate'],
	when: ['when'],
	rune: ['rune'],
	current: ['current', 'hasMore', 'cursor', 'canUndo', 'canRedo']
};

/** Names that count only where a property stands, because a variable or a word of the language has them too. */
const PROPERTIES = new Set(['with', ...PARTS.current]);

/** Words an app also uses for something else: not when they stand in a sentence. */
const COMMON = new Set(['when', 'rune', ...PROPERTIES]);

const PUBLIC_PREFIX = 'virtual:svelte-realtime/stream-';
/** @param {string} name */
const partsOf = (name) => Object.entries(PARTS).flatMap(([part, names]) => names.includes(name) ? [part] : []);
const NAMES = new RegExp('(?<![\\w$])(?:' + [...new Set(Object.values(PARTS).flat())].join('|') + ')(?![\\w$])', 'g');

// These define the names or use them for something else, and never call them
// on a stream of the app: the framework, the parser it reads page data with
// (`devalue` has a function `hydrate`), the adapter and this package.
const RUNTIME = /[\\/]node_modules[\\/](?:svelte|@sveltejs[\\/]kit|devalue|svelte-adapter-uws)[\\/]/;
const OWN = fileURLToPath(new URL('..', import.meta.url)).replaceAll('\\', '/');

/** Whether a file is one of this package. @param {string} id */
const _isOwn = (id) => {
	const file = id.replaceAll('\\', '/');
	return file.startsWith(OWN) || file.includes('/node_modules/svelte-realtime/');
};

// What a build puts in the place of a file of src/client/, if the client of the
// installed adapter has the exports that the other code uses.
const CORE = ['connectCore', 'getCoreConnection', 'onReservedEvent'];
const SLIM = ['getSendConnection', 'withManagedTopics'];
/** @type {Record<string, { code: string, needs?: string[] }>} */
const IN_A_BUILD = {
	'current-default.js': { code: 'export const addByDefault = null;' },
	'rpc-forms-default.js': { code: 'export const addByDefault = null;' },
	'adapter-link.js': { code: "export * from './adapter-link-core.js';", needs: CORE },
	'adapter-open.js': { code: "export { getSendConnection as openShared } from 'svelte-adapter-uws/client/core';", needs: SLIM },
	'topic-plane.js': { code: "export * from './managed-topics.js';", needs: [...CORE, ...SLIM] },
	'requests.js': { code: "export { getCoreConnection as withRequests } from 'svelte-adapter-uws/client/core';", needs: [...CORE, ...SLIM] }
};

/**
 * Whether the connection of the installed adapter has these exports. Older ones
 * do not, so ask the file.
 * @param {any} context @param {string} importer @param {string[]} names
 */
async function adapterHas(context, importer, names) {
	const core = await context.resolve('svelte-adapter-uws/client/core', importer);
	if (!core || core.external) return false;
	try {
		const code = readFileSync(core.id.split('?')[0], 'utf8');
		return names.every((name) => new RegExp('\\bexport\\b[^;]*\\b' + name + '\\b').test(code));
	} catch { return false; }
}

/**
 * The parts a browser module can need, judged by the names in its code. A name
 * counts wherever it could lead to the method: as an identifier, a property or
 * inside a string. Comments do not, and neither does the English word "when"
 * inside a sentence. `current` and the like are properties to read, so a
 * variable of that name does not count, and neither does the `with` of an
 * import attribute.
 * @param {string} code
 * @returns {string[]}
 */
export function _namedStreamParts(code) {
	const parts = new Set(Array.from(code.matchAll(NAMES), ([name]) => partsOf(name)).flat());
	if (parts.size === 0) return [];
	/** @type {any} */
	let tokens;
	// Code that Babel cannot read counts with every word in it.
	try { ({ tokens } = parse(code, { sourceType: 'unambiguous', errorRecovery: true, tokens: true, plugins: ['jsx'] })); } catch { return /** @type {string[]} */ ([...parts]); }
	tokens = tokens.filter((/** @type {any} */ token) => token.type !== 'CommentBlock' && token.type !== 'CommentLine');
	parts.clear();
	// A compiled component calls Svelte's own `$.mutate()`.
	const compiled = /import \* as \$ from ['"]svelte\/internal\/client['"]/.test(code);
	tokens.forEach((/** @type {any} */ token, /** @type {number} */ i) => {
		if (typeof token.value !== 'string') return;
		if (compiled && token.value === 'mutate' && tokens[i - 2]?.value === '$') return;
		for (const [name] of token.value.matchAll(NAMES)) {
			if (COMMON.has(name) && token.value !== name) continue;
			if (!PROPERTIES.has(name) || !isWord(token) || isProperty(tokens, i)) for (const part of partsOf(name)) parts.add(part);
		}
	});
	return /** @type {string[]} */ ([...parts]);
}

/** Whether a token is a name or a keyword, and not a text. @param {any} token */
const isWord = ({ type }) => type.label === 'name' || !!type.keyword;

/**
 * Whether a name stands where a property does: after a dot, or between the
 * braces of a pattern or an object.
 * @param {any[]} tokens @param {number} i
 */
function isProperty(tokens, i) {
	const before = tokens[i - 1]?.type.label;
	return before === '.' || before === '?.' || ((before === '{' || before === ',') && ['}', ',', ':', '='].includes(tokens[i + 1]?.type.label));
}

/**
 * Bring the parts into a module, in front of its first import: in an import
 * cycle another module can call the method before this one has run. No line
 * moves, so the source map stays right except for the columns of that line.
 *
 * Rollup reads every file as an ES module and keeps a `require` as it is, which
 * no browser has. Rolldown knows scripts and CommonJS, resolves `require`
 * there, and an import would turn the file into an ES module, with another
 * `this` and strict mode. A script with a `require` of its own gets it anyway.
 * @param {string} code
 * @param {string[]} parts
 * @param {boolean} rolldown
 */
function withParts(code, parts, rolldown) {
	/** @type {any} */
	let program;
	try { ({ program } = parse(code, { sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx'] })); } catch { /* the bundler reports it */ }
	const ownRequire = program?.body.some((/** @type {any} */ node) => [node.id, ...(node.declarations ?? []).map((/** @type {any} */ one) => one.id)].some((id) => id?.name === 'require'));
	const script = rolldown && program?.sourceType === 'script' && !ownRequire;
	const added = parts.map((part) => script ? 'require("' + PUBLIC_PREFIX + part + '");' : 'import "' + PUBLIC_PREFIX + part + '";').join('');
	const first = script ? program.body[0] : program?.body.find((/** @type {any} */ node) => node.source && /^(?:Import|Export)/.test(node.type));
	return first ? code.slice(0, first.start) + added + code.slice(first.start) : code + '\n' + added;
}

/**
 * The helper runs after Svelte has compiled the components, which the plugin
 * itself does not: Vite places the bundler's own plugins there.
 */
export function _streamPartsHelper() {
	/** Builds of a browser bundle the helper takes part in. @type {WeakSet<object>} */
	const running = new WeakSet();
	/** @param {any} context @param {{ ssr?: boolean } | undefined} [options] */
	const browser = (context, options) => context?.environment ? context.environment.config?.consumer !== 'server' : options?.ssr !== true;
	const state = {
		/** @param {any} context */
		active(context) { return !state.whole && running.has(context?.environment ?? state); },
		plugin: {
			name: 'svelte-realtime:stream-parts',
			/** @param {string} id */
			resolveId(id) {
				return id.startsWith(PUBLIC_PREFIX) ? '\0' + id : null;
			},
			/** @this {any} @param {string} id */
			async load(id) {
				if (!id.startsWith('\0' + PUBLIC_PREFIX)) return null;
				const part = id.slice(PUBLIC_PREFIX.length + 1);
				const add = '__add' + part[0].toUpperCase() + part.slice(1);
				// Straight from its own file: what a CommonJS module requires is kept
				// whole, and through the client that would be every part of it.
				const client = (await this.resolve('svelte-realtime/client', id))?.id ?? '';
				const file = _isOwn(client) && /[\\/]client\.js$/.test(client) ? client.slice(0, -3) + '/stream-' + part + '.js' : 'svelte-realtime/client';
				return { code: `import { ${add} } from ${JSON.stringify(file)};\n${add}();`, moduleSideEffects: true };
			},
			/** @this {any} */
			buildStart() {
				if (browser(this, { ssr: state.ssr })) running.add(this.environment ?? state);
			},
			/** @this {any} @param {string} code @param {string} id @param {{ ssr?: boolean }} [options] */
			async transform(code, id, options) {
				if (!state.active(this) || !browser(this, options) || id.startsWith('\0' + PUBLIC_PREFIX)) return null;
				// The generated module of a live file makes streams and calls nothing on them.
				// It has the word `cursor` as a merge kind, and the names of the app's functions.
				if (id.startsWith(VIRTUAL_PREFIX)) return null;
				if (/\.(?:css|s[ac]ss|less|styl(?:us)?|json)(?:\?|$)/.test(id)) return null;
				const file = id.replaceAll('\\', '/');
				if (_isOwn(file)) {
					const other = IN_A_BUILD[file.match(/\/client\/([\w-]+\.js)$/)?.[1] ?? ''];
					return other && (!other.needs || await adapterHas(this, id, other.needs)) ? { code: other.code, map: null } : null;
				}
				if (RUNTIME.test(file)) return null;
				const parts = _namedStreamParts(code);
				return parts.length > 0 ? { code: withParts(code, parts, !!this.meta?.rolldownVersion), map: null } : null;
			}
		},
		/** Vite 5 has no environments: whether this is the server build. */
		ssr: false,
		/** Whether every part goes into the build. */
		whole: false
	};
	return state;
}

/** The client export for each merge kind. */
export const MERGE_KINDS = { crud: '__mergeCrud', latest: '__mergeLatest', set: '__mergeSet', presence: '__mergePresence', cursor: '__mergeCursor' };

/** The entries that export `live`. */
const SERVER_ENTRY = /^svelte-realtime(?:\/server)?$/;

/** Where each kind of declaration takes its options, and its merge kind without them. */
const DECLARATIONS = new Map([['stream', { options: 2, merge: 'crud' }], ['channel', { options: 1, merge: 'set' }], ['derived', { options: 2, merge: 'set' }], ['aggregate', { options: 2, merge: 'set' }],
	['room', { options: 0, merge: 'crud' }], ['multiplayer', { options: 0, merge: 'crud' }]]);
const TRANSPARENT = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression']);

/** @param {any} node */
const plain = (node) => {
	while (node && TRANSPARENT.has(node.type)) node = node.expression;
	return node;
};

/**
 * Whether `live` in a live file is the one of this package, used only to
 * declare. A wrapper of the app can give every stream other options, and so can
 * a file that changes `live` or hands it on. The same goes for `pipe`, whose
 * stream is read as if it stood alone.
 * @param {any[]} body
 */
function usesOwnLive(body) {
	let own = false;
	let changed = false;
	for (const statement of body) {
		if (statement.type !== 'ImportDeclaration') continue;
		const ours = SERVER_ENTRY.test(statement.source.value);
		for (const { type, imported, local } of statement.specifiers) {
			const name = type === 'ImportSpecifier' ? imported.name ?? imported.value : null;
			if (local.name === 'live') own = ours && name === 'live';
			else if (local.name === 'pipe' && !(ours && name === 'pipe')) changed = true;
		}
	}
	/** @param {any} node @param {any} parent @param {string} key @param {any} above */
	const visit = (node, parent, key, above) => {
		if (changed || !node || typeof node !== 'object') return;
		if (Array.isArray(node)) { for (const item of node) visit(item, parent, key, above); return; }
		if (typeof node.type !== 'string' || node.type === 'ImportDeclaration') return;
		if (node.type === 'Identifier' && (node.name === 'live' || node.name === 'pipe')) {
			const named = (key === 'property' || key === 'key') && !parent.computed;
			const called = key === 'callee' && parent.type === 'CallExpression';
			const member = key === 'object' && node.name === 'live' && !(above?.type === 'AssignmentExpression' && above.left === parent) && above?.type !== 'UpdateExpression' && above?.type !== 'UnaryExpression';
			if (!named && !called && !member) changed = true;
			return;
		}
		for (const name in node) if (!/^(?:loc|extra|.*[cC]omments|typeAnnotation|typeParameters)$/.test(name)) visit(node[name], node, name, parent);
	};
	if (own) visit(body, null, '', null);
	return own && !changed;
}

/**
 * What the options of every exported stream say about the code it needs: its
 * merge kind, and whether its events can be numbered (`replay`, `delta`). Only
 * options written in the call itself count, without a spread or a computed
 * name, and `merge` as a string or not at all. A stream whose options come
 * from a variable, a call or a wrapper is left out and gets everything. The
 * answer is null when nothing in the file can be trusted.
 * @param {string} source - a live file, wrappers around its streams removed
 * @returns {Map<string, { merge: string, replay: boolean }> | null}
 */
export function _declaredStreams(source) {
	const streams = new Map();
	/** @type {any[]} */
	let body;
	try { body = parse(source, { sourceType: 'module', plugins: ['typescript', 'decorators-legacy'] }).program.body; } catch { return null; }
	if (!usesOwnLive(body)) return null;
	for (const { type, declaration } of body) {
		if (type !== 'ExportNamedDeclaration' || declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const { id, init } of declaration.declarations) {
			const call = plain(init);
			if (id.type !== 'Identifier' || call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed || call.callee.object.name !== 'live') continue;
			const kind = DECLARATIONS.get(call.callee.property.name);
			if (!kind || call.arguments.some((/** @type {any} */ argument) => argument.type === 'SpreadElement')) continue;
			const options = plain(call.arguments[kind.options]);
			let { merge } = kind;
			let replay = false;
			if (options) {
				if (options.type !== 'ObjectExpression' || options.properties.some((/** @type {any} */ member) => member.type === 'SpreadElement' || member.computed || (member.key.name ?? member.key.value) === '__proto__')) continue;
				/** @param {string} name */
				const written = (name) => options.properties.findLast((/** @type {any} */ member) => (member.key.name ?? member.key.value) === name);
				const value = written('merge');
				if (value) {
					if (plain(value.value)?.type !== 'StringLiteral') continue;
					merge = plain(value.value).value;
				}
				const buffer = plain(written('replay')?.value);
				replay = !!written('delta') || (!!written('replay') && !(buffer?.type === 'BooleanLiteral' && buffer.value === false));
			}
			streams.set(id.name, { merge, replay });
		}
	}
	return streams;
}
