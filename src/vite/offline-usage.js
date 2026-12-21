// @ts-check
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse } from '@babel/parser';
import { _runtimeImports } from './scanner.js';

const CLIENT_PACKAGE = 'svelte-realtime/client';

/**
 * A Vite HTML entry can import code outside the scanned source directory.
 * Keep the queue when it points elsewhere or has an inline module.
 * @param {string} index
 * @param {string} root
 * @param {boolean} required
 * @param {readonly string[]} [componentExtensions]
 */
function _uncertainHtmlEntry(index, root, required, componentExtensions) {
	let html;
	try { html = readFileSync(index, 'utf8'); }
	catch (error) { return required || error?.code !== 'ENOENT'; }
	const scanned = resolve(root, 'src');
	for (const [, attributes] of html.matchAll(/<script(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
		const fields = new Map();
		for (const [, name, double, single, bare] of attributes.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
			const key = name.toLowerCase();
			if (!fields.has(key)) fields.set(key, double ?? single ?? bare ?? '');
		}
		if (fields.get('type')?.trim().toLowerCase() !== 'module') continue;
		const src = fields.get('src');
		if (!src || src.startsWith('//') || /[\\%?#:]|\0/.test(src)) return true;
		const file = src.startsWith('/') ? resolve(root, src.slice(1)) : resolve(dirname(index), src);
		const inside = relative(scanned, file);
		if (isAbsolute(inside) || !_scannedSourcePath(inside, componentExtensions) || !existsSync(file)) return true;
	}
	return false;
}

/** @param {any} node @returns {string | null} */
function _staticName(node) {
	return node?.type === 'Identifier' ? node.name : node?.type === 'StringLiteral' ? node.value : null;
}

/** @param {any} node */
function _clientSpecifier(node) {
	return node?.value === CLIENT_PACKAGE ||
		(node?.type === 'TemplateLiteral' && !node.expressions.length && node.quasis[0].value.cooked === CLIENT_PACKAGE);
}

/**
 * A literal options object with only named own properties cannot acquire a
 * queue configuration from an unknown spread or computed key.
 * @param {any} node
 */
function _knownOptions(node) {
	return node?.type === 'ObjectExpression' && node.properties.every((/** @type {any} */ prop) => {
		const name = prop.computed ? (prop.key?.type === 'StringLiteral' ? prop.key.value : null) : _staticName(prop.key);
		return name !== null && name !== 'offline' && name !== '__proto__';
	});
}

/**
 * Decode JS string-literal escapes (`\/`, `\xNN`, `\uNNNN`, `\u{...}`, line
 * continuations) when checking for the client package specifier so escaped
 * imports cannot bypass the fast-path guard.
 * @param {string | undefined} text
 * @returns {string}
 */
function _decodeClientEscapes(text) {
	if (!text || !text.includes('\\')) return text ?? '';
	return text.replace(/\\(?:\r\n|[\r\n\u2028\u2029]|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]+)\}|([0-3][0-7]{0,2}|[4-7][0-7]?)|(.))/g,
		(_, hex2, hex4, hexBrace, oct, ch) => {
			if (hex2) return String.fromCharCode(parseInt(hex2, 16));
			if (hex4) return String.fromCharCode(parseInt(hex4, 16));
			if (hexBrace) {
				const cp = parseInt(hexBrace, 16);
				return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
			}
			if (oct) return String.fromCharCode(parseInt(oct, 8));
			return ch ?? '';
		});
}

/**
 * True when an `Identifier` node is a non-computed property/member key, label,
 * or exported alias name rather than a variable reference to an imported binding.
 * Shorthand `{ configure }` (`parent.shorthand === true`) and computed keys
 * (`{ [configure]: 1 }`, `obj[configure]`) ARE real references and return false.
 * @param {any} node
 * @param {any} parent
 * @returns {boolean}
 */
function _isNonReferenceIdentifier(node, parent) {
	if (!parent) return false;
	switch (parent.type) {
		case 'MemberExpression':
		case 'OptionalMemberExpression':
			return parent.property === node && !parent.computed;
		case 'ObjectProperty':
			return parent.key === node && !parent.computed && !parent.shorthand;
		case 'ObjectMethod':
		case 'ClassMethod':
		case 'ClassProperty':
		case 'PropertyDefinition':
		case 'MethodDefinition':
		case 'TSPropertySignature':
		case 'TSMethodSignature':
			return parent.key === node && !parent.computed;
		case 'TSQualifiedName':
			return parent.right === node;
		case 'LabeledStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
			return parent.label === node;
		case 'ExportSpecifier':
			return parent.exported === node && parent.local !== node && parent.local?.start !== node.start;
		default:
			return false;
	}
}

/**
 * Keep the queue when an imported configure binding escapes a direct
 * options-object call or when the options depend on runtime values.
 * @param {string} code
 * @param {string} file
 * @param {string} [markup] Svelte markup, where a script binding may be read
 * @param {string} [fullSource] Full component source for conservative occurrence accounting
 */
function _uncertainConfigure(code, file, markup, fullSource) {
	// Markup expressions (or any unextracted script block) can load the client directly.
	if (markup) {
		const decodedMarkup = _decodeClientEscapes(markup);
		if (decodedMarkup.includes(CLIENT_PACKAGE) && (
			/\b(?:import|require)\s*(?:\(|\/[/*])/.test(decodedMarkup) ||
			(/(['"`])svelte-realtime\/client\1/.test(decodedMarkup) && (/\b(?:import|export|require)\b/.test(decodedMarkup) || /\\u/i.test(markup)))
		)) return true;
	}
	if (!code.includes(CLIENT_PACKAGE) && !_decodeClientEscapes(code).includes(CLIENT_PACKAGE)) return false;
	/** @type {any} */
	let program;
	try {
		const typescript = /\.[cm]?tsx?$/.test(file) || fullSource !== undefined || /\.(?:svelte|svx)$/.test(file);
		const jsx = /\.(?:jsx|tsx)$/.test(file);
		program = parse(code, {
			sourceType: 'unambiguous',
			createImportExpressions: true,
			plugins: [...(typescript ? /** @type {const} */ (['typescript']) : []), ...(jsx ? /** @type {const} */ (['jsx']) : [])]
		}).program;
	} catch { return true; }
	const imports = new Set();
	const namespaces = new Set();
	/** @type {Map<string, number>} */
	const safeCounts = new Map();
	const addSafe = (/** @type {string} */ name, /** @type {number} */ count = 1) => safeCounts.set(name, (safeCounts.get(name) ?? 0) + count);
	let parsedClientDecls = 0;
	for (const node of program.body) {
		if (node.source?.value !== CLIENT_PACKAGE) continue;
		if (fullSource !== undefined && !/^(['"])svelte-realtime\/client\1$/.test(code.slice(node.source.start, node.source.end))) return true;
		parsedClientDecls++;
		if (node.type !== 'ImportDeclaration') {
			if (node.type === 'ExportAllDeclaration' || node.specifiers?.some((/** @type {any} */ specifier) =>
				specifier.type === 'ExportNamespaceSpecifier' || _staticName(specifier.local) === 'configure')) return true;
			continue;
		}
		if (node.importKind === 'type') continue;
		for (const specifier of node.specifiers) {
			if (specifier.type === 'ImportNamespaceSpecifier') {
				namespaces.add(specifier.local.name);
				addSafe(specifier.local.name, 1);
			} else if (specifier.type !== 'ImportSpecifier') return true;
			else if (specifier.importKind !== 'type' && _staticName(specifier.imported) === 'configure') {
				imports.add(specifier.local.name);
				const sameName = specifier.imported.start !== specifier.local.start &&
					code.slice(specifier.imported.start, specifier.imported.end) === specifier.local.name;
				addSafe(specifier.local.name, sameName ? 2 : 1);
			}
		}
	}
	if (markup && [...imports, ...namespaces].some((name) => markup.includes(name))) return true;
	/** @type {{ node: any, parent: any, grandparent: any }[]} */
	const pending = [{ node: program, parent: null, grandparent: null }];
	for (const next of pending) {
		const { node, parent, grandparent } = next;
		if ((node.type === 'ImportExpression' && _clientSpecifier(node.source)) ||
			(node.type === 'TSExternalModuleReference' && node.expression?.value === CLIENT_PACKAGE) ||
			(node.type === 'CallExpression' && node.callee?.name === 'require' && _clientSpecifier(node.arguments[0]))) return true;
		if (node.type === 'Identifier' && parent?.type !== 'ImportSpecifier' && parent?.type !== 'ImportNamespaceSpecifier') {
			if ((imports.has(node.name) || namespaces.has(node.name)) && _isNonReferenceIdentifier(node, parent)) {
				addSafe(node.name, 1);
			} else {
				if (imports.has(node.name)) {
					if (!(parent?.type === 'CallExpression' && parent.callee === node && parent.arguments.length === 1 && _knownOptions(parent.arguments[0]))) return true;
					addSafe(node.name, 1);
				}
				if (namespaces.has(node.name)) {
					if (parent?.type !== 'MemberExpression' || parent.object !== node) return true;
					const name = parent.computed ? (parent.property.type === 'StringLiteral' ? parent.property.value : null) : _staticName(parent.property);
					if (name === null || (name === 'configure' && !(grandparent?.type === 'CallExpression' && grandparent.callee === parent && grandparent.arguments.length === 1 && _knownOptions(grandparent.arguments[0])))) return true;
					addSafe(node.name, 1);
				}
			}
		}
		for (const value of Object.values(node)) {
			for (const child of Array.isArray(value) ? value : [value]) {
				if (child && typeof child === 'object' && typeof child.type === 'string') pending.push({ node: child, parent: node, grandparent: parent });
			}
		}
	}
	if (fullSource !== undefined) {
		// Fail safe if any client specifier or imported configure binding exists
		// outside verified AST nodes (e.g. Unicode escapes, comments, or unextracted blocks).
		if ((imports.size || namespaces.size) && /\\u/i.test(fullSource)) return true;
		const rawClientCount = _decodeClientEscapes(fullSource).match(/(['"`])svelte-realtime\/client\1/g)?.length ?? 0;
		if (rawClientCount > parsedClientDecls) return true;
		for (const name of [...imports, ...namespaces]) {
			const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const rawCount = fullSource.match(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g'))?.length ?? 0;
			if (rawCount > (safeCounts.get(name) ?? 0)) return true;
		}
	}
	return false;
}

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.svelte', '.svx']);

/**
 * Whether `path` ends with a configured extra Svelte component extension
 * (such as `.md` or `.svelte.md` for mdsvex). Requires a non-empty stem
 * before the extension so dotfiles like `.md` never match.
 * @param {string} path
 * @param {readonly string[] | undefined} componentExtensions
 * @returns {boolean}
 */
function _hasComponentExtension(path, componentExtensions) {
	if (!componentExtensions?.length) return false;
	const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
	const base = slash >= 0 ? path.slice(slash + 1) : path;
	for (const ext of componentExtensions) {
		if (base.length > ext.length && base.endsWith(ext)) return true;
	}
	return false;
}

/** @type {((source: string) => any) | null | undefined} */
let _cachedSvelteParse;

/**
 * Resolve `svelte/compiler`'s `parse` function from `file`'s project or the
 * local peer install. Returns null when `svelte` is not installed.
 * @param {string} [file]
 * @returns {((source: string) => any) | null}
 */
function _getSvelteParse(file) {
	if (file && isAbsolute(file)) {
		try { return createRequire(file)('svelte/compiler').parse; } catch { /* fall back to local peer */ }
	}
	if (_cachedSvelteParse === undefined) {
		try { _cachedSvelteParse = createRequire(import.meta.url)('svelte/compiler').parse; }
		catch { _cachedSvelteParse = null; }
	}
	return _cachedSvelteParse;
}

const SCRIPT_SRC_ATTR_RE = /(?:^|[\s/"'])src(?:\s*=|[\s/>])/i;

/**
 * Partition a `.svelte` file using `svelte/compiler` so top-level `<script>`
 * ranges match the Svelte compiler itself. Returns null when `svelte/compiler`
 * is unavailable or the file needs custom preprocessing.
 * @param {string} file
 * @param {string} source
 * @returns {{ scripts: string[], markup: string, unsafe?: boolean } | null}
 */
function _parseSvelteComponent(file, source) {
	const svelteParse = _getSvelteParse(file);
	if (!svelteParse) return null;
	let ast;
	try { ast = svelteParse(source); } catch { return null; }
	for (const scriptNode of [ast.module, ast.instance]) {
		if (scriptNode && typeof scriptNode.start === 'number' && typeof scriptNode.content?.start === 'number') {
			const openTag = source.slice(scriptNode.start + 7, scriptNode.content.start);
			if (SCRIPT_SRC_ATTR_RE.test(openTag)) {
				return { scripts: [], markup: source, unsafe: true };
			}
		}
	}
	const blocks = [ast.module?.content, ast.instance?.content]
		.filter((content) => content && typeof content.start === 'number' && typeof content.end === 'number')
		.sort((a, b) => a.start - b.start);
	/** @type {string[]} */
	const scripts = [];
	/** @type {string[]} */
	const markupParts = [];
	let cursor = 0;
	for (const content of blocks) {
		if (content.start < cursor) return null;
		markupParts.push(source.slice(cursor, content.start));
		scripts.push(source.slice(content.start, content.end));
		cursor = content.end;
	}
	markupParts.push(source.slice(cursor));
	return { scripts, markup: markupParts.join('') };
}

/**
 * Scan from `<script` to its closing `>`, skipping quoted attributes.
 * Returns the index of `>`, or -1 if unclosed or malformed.
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
function _findScriptTagEnd(source, start) {
	for (let i = start + 7; i < source.length; i++) {
		const ch = source[i];
		if (ch === '>') return i;
		if (ch === '<') return -1;
		if (ch === '"' || ch === '\'') {
			const end = source.indexOf(ch, i + 1);
			if (end < 0) return -1;
			i = end;
		}
	}
	return -1;
}

/**
 * Conservative fallback partition for `.svx` files and `.svelte` files that
 * need custom preprocessing (`svelte/compiler` could not parse them). Never
 * strips `<style>` blocks so markup or expressions can never be hidden; only
 * extracts `<script>` bodies for AST verification alongside full-source
 * occurrence accounting, and fails safe on external `<script src=...>`.
 * @param {string} source
 * @returns {{ scripts: string[], markup: string, unsafe?: boolean }}
 */
function _scanFallbackComponent(source) {
	/** @type {string[]} */
	const scripts = [];
	/** @type {string[]} */
	const markupParts = [];
	let markupStart = 0;
	let pos = 0;
	while (pos < source.length) {
		const idx = source.indexOf('<script', pos);
		if (idx < 0) break;
		const after = source[idx + 7];
		if (after !== '>' && after !== '/' && !/\s/.test(after ?? '')) {
			pos = idx + 7;
			continue;
		}
		const tagEnd = _findScriptTagEnd(source, idx);
		if (tagEnd < 0) { pos = idx + 7; continue; }
		if (SCRIPT_SRC_ATTR_RE.test(source.slice(idx + 7, tagEnd + 1))) {
			return { scripts: [], markup: source, unsafe: true };
		}
		if (source[tagEnd - 1] === '/') {
			pos = tagEnd + 1;
			continue;
		}
		const closeRe = /<\/script\s*>/g;
		closeRe.lastIndex = tagEnd + 1;
		const close = closeRe.exec(source);
		markupParts.push(source.slice(markupStart, tagEnd + 1));
		if (!close) {
			scripts.push(source.slice(tagEnd + 1));
			markupStart = source.length;
			break;
		}
		scripts.push(source.slice(tagEnd + 1, close.index));
		markupStart = close.index;
		pos = close.index + close[0].length;
	}
	if (markupStart < source.length) markupParts.push(source.slice(markupStart));
	return { scripts, markup: markupParts.join('') };
}

/**
 * Whether one source file can configure the offline queue. Styles in a
 * Svelte component are ignored, so a `.offline` class does not count.
 * @param {string} file
 * @param {string} source
 * @param {readonly string[]} [componentExtensions] Extra Svelte component extensions (e.g. `.md` for mdsvex)
 * @returns {boolean}
 */
export function _sourceUsesOffline(file, source, componentExtensions) {
	if (/\.d\.[cm]?ts$/.test(file)) return false;
	const isSvelte = /\.svelte$/i.test(file);
	const isPreprocessed = !isSvelte && (/\.svx$/i.test(file) || _hasComponentExtension(file, componentExtensions));
	if (!isSvelte && !isPreprocessed) return _uncertainConfigure(source, file);
	// Most components neither reference the client nor load an external
	// script. Keep the full parser for escaped imports and script sources.
	if (!source.includes(CLIENT_PACKAGE) && !source.includes('\\') && (!/<script/i.test(source) || !/src/i.test(source))) return false;
	const parsed = (isSvelte && _parseSvelteComponent(file, source)) || _scanFallbackComponent(source);
	if (parsed.unsafe) return true;
	return _uncertainConfigure(parsed.scripts.join('\n'), file, parsed.markup, source);
}

/**
 * Whether the scan reads a file at this path below a scanned folder: a
 * source extension, not a declaration file, and no dependency or dot folder
 * on the way. The dev server's watcher applies the same rule.
 * @param {string} path Relative to the scanned folder
 * @param {readonly string[]} [componentExtensions] Extra Svelte component extensions (e.g. `.md` for mdsvex)
 * @returns {boolean}
 */
export function _scannedSourcePath(path, componentExtensions) {
	const parts = path.split(/[\\/]/);
	if (parts.some((part) => part === '' || part === '..' || part === 'node_modules' || part.startsWith('.'))) return false;
	if (/\.d\.[cm]?ts$/.test(path)) return false;
	return SOURCE_EXTENSIONS.has(extname(path)) || _hasComponentExtension(path, componentExtensions);
}

/**
 * The first file found below `directory` that can configure the offline queue,
 * as a path relative to it with forward slashes. With `imports`, the rest is
 * read for the adapter clients it imports. Symbolic links are followed once
 * each; a file reached through a link is named by its path through it.
 * @param {string} directory
 * @param {{ mode?: 'first'|'imports', skip?: (real: string) => boolean, uncertain?: () => void,
 *    imports?: Set<string>, negatives?: Map<string, string>, componentExtensions?: readonly string[] }} [options]
 * @returns {string[]}
 */
export function _offlineSourceFiles(directory, { mode = 'first', skip, uncertain, imports, negatives, componentExtensions } = {}) {
	/** @type {string[]} */
	const found = [];
	const seen = new Set();
	const pending = [directory];
	while (pending.length > 0) {
		const current = /** @type {string} */ (pending.pop());
		let real;
		try { real = _realpath(current); }
		catch (error) {
			if (current !== directory || error?.code !== 'ENOENT') uncertain?.();
			continue;
		}
		if (seen.has(real) || skip?.(real)) continue;
		seen.add(real);
		let entries;
		try { entries = readdirSync(current, { withFileTypes: true }); }
		catch { uncertain?.(); continue; }
		for (const entry of entries) {
			if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
			const path = join(current, entry.name);
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try { const stat = statSync(path); isDirectory = stat.isDirectory(); isFile = stat.isFile(); }
				catch { uncertain?.(); continue; }
			}
			if (isDirectory) pending.push(path);
			else if (isFile && _scannedSourcePath(entry.name, componentExtensions)) {
				// Still enumerate new names on watcher readiness. Only an unchanged
				// file that was read successfully can skip its second read and parse.
				const before = negatives && mode !== 'imports' ? stamp(path) : undefined;
				if (typeof before === 'string' && negatives?.get(path) === before) continue;
				let source;
				try { source = readFileSync(path, 'utf8'); }
				catch { uncertain?.(); continue; }
				if (imports && /plugins\/(cursor|presence)\/client/.test(source)) collectClientImports(imports, directory, path, source, componentExtensions);
				if (mode === 'imports') continue;
				if (!_sourceUsesOffline(path, source, componentExtensions)) {
					if (typeof before === 'string') negatives?.set(path, before);
					continue;
				}
				found.push(relative(directory, path).split(sep).join('/'));
				if (!imports) return found;
				mode = 'imports';
			}
		}
	}
	return found;
}

// Check only actual imports, never examples in strings or prose.
/** @param {Set<string>} found @param {string} directory @param {string} file @param {string} source @param {readonly string[]} [componentExtensions] */
function collectClientImports(found, directory, file, source, componentExtensions) {
	if (/(?:^|[\\/])(?:server|tests?|__tests__)[\\/]|(?:^|[.\\/])(?:server|test|spec)\.[cm]?[jt]sx?$/.test(relative(directory, file))) return;
	const scripts = file.endsWith('.svelte')
		? _parseSvelteComponent(file, source)?.scripts
		: (/\.svx$/i.test(file) || _hasComponentExtension(file, componentExtensions))
			? _scanFallbackComponent(source).scripts
			: [source];
	for (const code of scripts ?? []) {
		try {
			for (const id of _runtimeImports(code)) {
				if (/^svelte-adapter-(uws|ws|bunserve)\/plugins\/(cursor|presence)\/client$/.test(id)) found.add(id);
			}
		} catch { /* Leave preprocessed sources to Vite. */ }
	}
}

/**
 * Resolves installed packages the way Node does, from the nearest
 * `node_modules/<name>` walking up, and names each by its real folder. Each
 * `node_modules` folder is listed once per scan and each link resolved once,
 * instead of probing the disk for every dependency at every level.
 * @param {((path: string) => void) | undefined} track
 * @param {() => void} uncertain
 */
function _packageResolver(track, uncertain) {
	/** @type {Map<string, Map<string, import('node:fs').Dirent> | null>} */
	const listings = new Map();
	/** @type {Map<string, string>} */
	const reals = new Map();
	/** @param {string} directory */
	const list = (directory) => {
		let listing = listings.get(directory);
		if (listing === undefined) {
			track?.(directory);
			try { listing = new Map(readdirSync(directory, { withFileTypes: true }).map((entry) => [entry.name, entry])); }
			catch (error) {
				if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') uncertain();
				listing = null;
			}
			listings.set(directory, listing);
		}
		return listing;
	};
	/** @param {string} directory */
	const real = (directory) => {
		let path = reals.get(directory);
		if (path === undefined) {
			track?.(directory);
			try { path = _realpath(directory); }
			catch { uncertain(); path = resolve(directory); }
			reals.set(directory, path);
		}
		return path;
	};
	/**
	 * @param {string} name
	 * @param {string} from A real folder
	 * @returns {string | null}
	 */
	return (name, from) => {
		const slash = name.indexOf('/');
		for (let directory = from; ;) {
			const modules = join(directory, 'node_modules');
			const parent = slash === -1 ? modules : join(modules, name.slice(0, slash));
			const entry = list(parent)?.get(slash === -1 ? name : name.slice(slash + 1));
			if (entry && (entry.isDirectory() || entry.isSymbolicLink())) {
				const path = join(parent, entry.name);
				return entry.isSymbolicLink() ? real(path) : join(real(parent), entry.name);
			}
			const up = dirname(directory);
			if (up === directory) return null;
			directory = up;
		}
	};
}

/**
 * The faster system call fails on some Windows RAM disks, where every folder
 * would otherwise count as unreadable.
 * @param {string} path
 */
function _realpath(path) {
	try { return realpathSync.native(path); }
	catch { return realpathSync(path); }
}

/**
 * Whether `path` is `directory` or lies below it.
 * @param {string} directory
 * @param {string} path
 */
function _within(directory, path) {
	const inside = relative(directory, path);
	return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
}

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/**
 * The app's package: the nearest folder at or above `root` with a manifest.
 * @param {string} root
 * @returns {{ directory: string, manifestPath: string, manifest: any } | null}
 */
function _appPackage(root) {
	for (let directory = resolve(root); ;) {
		const manifestPath = join(directory, 'package.json');
		if (existsSync(manifestPath)) {
			try { return { directory: _realpath(directory), manifestPath: _realpath(manifestPath), manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) }; }
			catch { return null; }
		}
		const up = dirname(directory);
		if (up === directory) return null;
		directory = up;
	}
}

/** @typedef {{ app: string | null, dependents: string[], files: string[], uncertain: boolean }} DependencyGraph */

/**
 * What the app's dependencies are made of: the real folders of the packages
 * it depends on, directly or through other packages, that themselves depend
 * on svelte-realtime (such a package can call `configure()` for the app); the
 * files that change when the dependencies do (the app's manifest and the
 * lockfile of its workspace); and whether Yarn Plug'n'Play installed them,
 * which leaves no node_modules folder to read. Dependencies resolve the way
 * Node resolves them, so a workspace package the app does not depend on, or
 * the app's own link in a workspace, never counts, and pnpm's nested copies
 * do.
 * @param {string} root
 * @param {{ reuse?: (app: string, manifest: unknown) => DependencyGraph | undefined }} [startup]
 * @returns {DependencyGraph}
 */
function _dependencies(root, startup) {
	const app = _appPackage(root);
	/** @type {string[]} */
	const dependents = [];
	/** @type {string[]} */
	const files = [];
	let pnp = !!process.versions.pnp;
	if (app === null) return { app: null, dependents, files, uncertain: true };
	files.push(app.manifestPath);
	for (let directory = app.directory; ;) {
		if (existsSync(join(directory, '.pnp.cjs')) || existsSync(join(directory, '.pnp.js'))) pnp = true;
		const lockfile = LOCKFILES.find((name) => existsSync(join(directory, name)));
		if (lockfile) { files.push(join(directory, lockfile)); break; }
		const up = dirname(directory);
		if (up === directory) break;
		directory = up;
	}
	const appReal = app.directory;
	// Between config resolution and watcher readiness, reuse the dependency
	// graph only if every manifest and resolution directory is unchanged.
	// A newly installed nested package can change an ancestor resolution.
	const cached = startup?.reuse?.(appReal, app.manifest);
	if (cached && !pnp && files.join('\0') === cached.files.join('\0')) return cached;
	const stamps = startup && !startup.reuse && !pnp ? new Map() : null;
	const track = stamps ? (/** @type {string} */ path) => {
		if (!stamps.has(path)) stamps.set(path, stamp(path));
	} : undefined;
	for (const file of files) track?.(file);
	let uncertain = pnp;
	const resolvePackage = _packageResolver(track, () => { uncertain = true; });
	const visited = new Set([appReal]);
	/** @type {Array<{ directory: string, manifest: any, fields: string[] }>} */
	const pending = [{ directory: appReal, manifest: app.manifest, fields: ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] }];
	while (pending.length > 0) {
		const { directory, manifest, fields } = /** @type {(typeof pending)[number]} */ (pending.pop());
		/** @type {Set<string>} */
		const names = new Set();
		for (const field of fields) {
			if (manifest && typeof manifest[field] === 'object' && manifest[field] !== null) {
				for (const name of Object.keys(manifest[field])) names.add(name);
			}
		}
		for (const name of names) {
			if (name === 'svelte-realtime') continue;
			const real = resolvePackage(name, directory);
			if (real === null) {
				if ((Object.hasOwn(manifest.dependencies ?? {}, name) ||
					(fields.includes('devDependencies') && Object.hasOwn(manifest.devDependencies ?? {}, name))) &&
					!Object.hasOwn(manifest.optionalDependencies ?? {}, name)) uncertain = true;
				continue;
			}
			if (visited.has(real)) continue;
			visited.add(real);
			track?.(join(real, 'package.json'));
			let child;
			try { child = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')); }
			catch { uncertain = true; continue; }
			if (!child || child.name === 'svelte-realtime') continue;
			const declares = ['dependencies', 'peerDependencies', 'optionalDependencies']
				.some((field) => child[field] && typeof child[field] === 'object' && Object.hasOwn(child[field], 'svelte-realtime'));
			// A package that holds the app, such as a workspace root, would
			// read the app's own build output.
			if (declares && !_within(real, appReal)) dependents.push(real);
			pending.push({ directory: real, manifest: child, fields: ['dependencies', 'optionalDependencies', 'peerDependencies'] });
		}
	}
	const result = { app: appReal, dependents: dependents.sort(), files, uncertain };
	if (startup && stamps && !uncertain) {
		const manifest = JSON.stringify(app.manifest);
		startup.reuse = (directory, current) => {
			if (directory !== appReal || JSON.stringify(current) !== manifest) return;
			for (const [path, before] of stamps) if (stamp(path) !== before) return;
			return result;
		};
	}
	return result;
}

/** @param {string} path */
function stamp(path) {
	try {
		const s = statSync(path, { throwIfNoEntry: false });
		return s && [s.ino, s.mtimeMs, s.ctimeMs, s.size].join(':');
	} catch { return NaN; }
}

/**
 * The real folders of the packages the app at `root` depends on that depend
 * on svelte-realtime.
 * @param {string} root
 * @returns {string[]}
 */
export function _realtimeDependents(root) {
	return _dependencies(root).dependents;
}

/**
 * What can configure the client offline queue in the project at `root`: the
 * first match under `src/` or, if none, whether a package the app depends on that
 * uses svelte-realtime has an offline configuration, and the files and
 * folders whose changes can change that answer. Under Yarn Plug'n'Play the
 * dependencies cannot be read, so they count as configuring the queue.
 * @param {string} root
 * @param {string[]} [additionalHtml] Framework templates read by the browser build
 * @param {{ imports?: Set<string>, negatives?: Map<string, string>, reuse?: (app: string, manifest: unknown) => DependencyGraph | undefined }} [startup]
 * @param {readonly string[]} [componentExtensions] Extra Svelte component extensions (e.g. `.md` for mdsvex)
 * @returns {{ sourceFiles: string[], dependents: boolean, dependentFolders: string[], watchFiles: string[] }}
 */
export function _offlineUsage(root, additionalHtml = [], startup, componentExtensions) {
	const entries = [...new Set([join(resolve(root), 'index.html'), ...additionalHtml])];
	let sourceUncertain = entries.some(entry => _uncertainHtmlEntry(entry, root, additionalHtml.includes(entry), componentExtensions));
	const negatives = startup && (startup.negatives ??= new Map());
	const sourceFiles = _offlineSourceFiles(join(resolve(root), 'src'), {
		mode: 'first', imports: startup?.imports, negatives, componentExtensions, uncertain: () => { sourceUncertain = true; }
	});
	// The watcher looks again when this match disappears. Until then no
	// dependency can change the decision, including a linked workspace.
	if (sourceFiles.length) return { sourceFiles, dependents: false, dependentFolders: [], watchFiles: entries };
	const { app, dependents: dependentFolders, files, uncertain } = _dependencies(root, startup);
	let dependents = uncertain || sourceUncertain;
	for (const directory of dependentFolders) {
		if (dependents) break;
		// A link inside the package can lead into the app and its build output.
		const skip = app === null ? undefined : (/** @type {string} */ real) => _within(app, real) && !_within(directory, real);
		if (_offlineSourceFiles(directory, { mode: 'first', skip, negatives, uncertain: () => { dependents = true; } }).length > 0) dependents = true;
	}
	return { sourceFiles, dependents, dependentFolders, watchFiles: [...files, ...entries] };
}

/**
 * Whether the project at `root` can configure the client offline queue.
 * @param {string} root
 * @param {readonly string[]} [componentExtensions] Extra Svelte component extensions (e.g. `.md` for mdsvex)
 * @returns {boolean}
 */
export function _projectUsesOffline(root, componentExtensions) {
	const usage = _offlineUsage(root, [], undefined, componentExtensions);
	return usage.sourceFiles.length > 0 || usage.dependents;
}
