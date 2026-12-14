// @ts-check
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { parse } from '@babel/parser';

const CLIENT_PACKAGE = 'svelte-realtime/client';

/**
 * A Vite HTML entry can import code outside the scanned source directory.
 * Keep the queue when it points elsewhere or has an inline module.
 * @param {string} index
 * @param {string} root
 * @param {boolean} required
 */
function _uncertainHtmlEntry(index, root, required) {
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
		if (isAbsolute(inside) || !_scannedSourcePath(inside) || !existsSync(file)) return true;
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
 * Keep the queue when an imported configure binding escapes a direct
 * options-object call or when the options depend on runtime values.
 * @param {string} code
 * @param {string} file
 * @param {string} [markup] Svelte markup, where a script binding may be read
 */
function _uncertainConfigure(code, file, markup) {
	// Markup expressions can load their own client without a script binding.
	if (markup?.includes(CLIENT_PACKAGE) && /\b(?:import|require)\s*(?:\(|\/[/*])/.test(markup)) return true;
	if (!code.includes(CLIENT_PACKAGE)) return false;
	/** @type {any} */
	let program;
	try {
		const typescript = /\.[cm]?tsx?$/.test(file) || /\.(?:svelte|svx)$/.test(file);
		const jsx = /\.(?:jsx|tsx)$/.test(file);
		program = parse(code, {
			sourceType: 'unambiguous',
			createImportExpressions: true,
			plugins: [...(typescript ? /** @type {const} */ (['typescript']) : []), ...(jsx ? /** @type {const} */ (['jsx']) : [])]
		}).program;
	} catch { return true; }
	const imports = new Set();
	const namespaces = new Set();
	for (const node of program.body) {
		if (node.source?.value !== CLIENT_PACKAGE) continue;
		if (node.type !== 'ImportDeclaration') {
			if (node.type === 'ExportAllDeclaration' || node.specifiers?.some((/** @type {any} */ specifier) =>
				specifier.type === 'ExportNamespaceSpecifier' || _staticName(specifier.local) === 'configure')) return true;
			continue;
		}
		if (node.importKind === 'type') continue;
		for (const specifier of node.specifiers) {
			if (specifier.type === 'ImportNamespaceSpecifier') namespaces.add(specifier.local.name);
			else if (specifier.type !== 'ImportSpecifier') return true;
			else if (specifier.importKind !== 'type' && _staticName(specifier.imported) === 'configure') imports.add(specifier.local.name);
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
			if (imports.has(node.name) && !(parent?.type === 'CallExpression' && parent.callee === node && parent.arguments.length === 1 && _knownOptions(parent.arguments[0]))) return true;
			if (namespaces.has(node.name)) {
				if (parent?.type !== 'MemberExpression' || parent.object !== node) return true;
				const name = parent.computed ? (parent.property.type === 'StringLiteral' ? parent.property.value : null) : _staticName(parent.property);
				if (name === null || (name === 'configure' && !(grandparent?.type === 'CallExpression' && grandparent.callee === parent && grandparent.arguments.length === 1 && _knownOptions(grandparent.arguments[0])))) return true;
			}
		}
		for (const value of Object.values(node)) {
			for (const child of Array.isArray(value) ? value : [value]) {
				if (child && typeof child === 'object' && typeof child.type === 'string') pending.push({ node: child, parent: node, grandparent: parent });
			}
		}
	}
	return false;
}

/**
 * Source that can configure or read the client offline queue: an `offline`
 * key, a shorthand `{ offline }` property (also before a comment), `.offline`
 * member access, a quoted or bracketed `'offline'` key, or an exported
 * `offline` binding that a spread or namespace import can hand to
 * `configure()`. A word in prose, an `'offline'` event name, a plain
 * parameter or a CSS class does not count. A match only keeps the queue in
 * the build, so the pattern errs on the side of matching.
 */
const OFFLINE_USAGE = new RegExp([
	/(?<![\w$])offline\s*:/.source,
	/[{,]\s*offline\s*(?=[,}]|\/[/*])/.source,
	/\.offline(?![\w$-])/.source,
	/['"`]offline['"`]\s*:/.source,
	/\[\s*['"`]offline['"`]\s*\]/.source,
	/\bexport\s+(?:const|let|var|async\s+function|function\*?)\s*offline(?![\w$])/.source,
	/\bexport\s*\{[^}]*(?<![\w$])offline(?![\w$])[^}]*\}/.source
].join('|'));

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.svelte', '.svx', '.json']);

/**
 * Whether one source file can configure the offline queue. Styles in a
 * Svelte component are ignored, so a `.offline` class does not count.
 * @param {string} file
 * @param {string} source
 * @returns {boolean}
 */
export function _sourceUsesOffline(file, source) {
	if (/\.d\.[cm]?ts$/.test(file)) return false;
	if (!/\.(?:svelte|svx)$/.test(file)) return OFFLINE_USAGE.test(source) || _uncertainConfigure(source, file);
	// Preserve <script> blocks untouched before stripping HTML comments and
	// top-level <style> blocks so a <style> tag in a script or comment can never hide code.
	const code = source.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi, block => /^<script\b/i.test(block) ? block : '');
	if (OFFLINE_USAGE.test(code)) return true;
	const scripts = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
	return _uncertainConfigure([...code.matchAll(scripts)].map((match) => match[1]).join('\n'), file, code.replace(scripts, ''));
}

/**
 * Whether the scan reads a file at this path below a scanned folder: a
 * source extension, not a declaration file, and no dependency or dot folder
 * on the way. The dev server's watcher applies the same rule.
 * @param {string} path Relative to the scanned folder
 * @returns {boolean}
 */
export function _scannedSourcePath(path) {
	const parts = path.split(/[\\/]/);
	if (parts.some((part) => part === '' || part === '..' || part === 'node_modules' || part.startsWith('.'))) return false;
	return SOURCE_EXTENSIONS.has(extname(path)) && !/\.d\.[cm]?ts$/.test(path);
}

/**
 * The files below `directory` that can configure the offline queue, as
 * paths relative to it with forward slashes. Symbolic links are followed
 * once each; a file reached through a link is named by its path through it.
 * @param {string} directory
 * @param {boolean} [first] Stop at the first match
 * @param {(real: string) => boolean} [skip] Real folders never read, even through a link
 * @param {() => void} [uncertain] Called when a relevant path cannot be read
 * @returns {string[]}
 */
export function _offlineSourceFiles(directory, first = false, skip, uncertain) {
	/** @type {string[]} */
	const found = [];
	const seen = new Set();
	const pending = [directory];
	while (pending.length > 0) {
		const current = /** @type {string} */ (pending.pop());
		let real;
		try { real = realpathSync(current); }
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
			else if (isFile && _scannedSourcePath(entry.name)) {
				let source;
				try { source = readFileSync(path, 'utf8'); }
				catch { uncertain?.(); continue; }
				if (!_sourceUsesOffline(path, source)) continue;
				found.push(relative(directory, path).split(sep).join('/'));
				if (first) return found;
			}
		}
	}
	return found.sort();
}

/**
 * Resolves installed packages the way Node does, from the nearest
 * `node_modules/<name>` walking up, and names each by its real folder. Each
 * `node_modules` folder is listed once per scan and each link resolved once,
 * instead of probing the disk for every dependency at every level.
 */
function _packageResolver() {
	/** @type {Map<string, Map<string, import('fs').Dirent> | null>} */
	const listings = new Map();
	/** @type {Map<string, string>} */
	const reals = new Map();
	/** @param {string} directory */
	const list = (directory) => {
		let listing = listings.get(directory);
		if (listing === undefined) {
			try { listing = new Map(readdirSync(directory, { withFileTypes: true }).map((entry) => [entry.name, entry])); }
			catch { listing = null; }
			listings.set(directory, listing);
		}
		return listing;
	};
	/** @param {string} directory */
	const real = (directory) => {
		let path = reals.get(directory);
		if (path === undefined) {
			path = _realpath(directory);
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

/** @param {string} path */
function _realpath(path) {
	try { return realpathSync(path); }
	catch { return resolve(path); }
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
 * @returns {{ app: string | null, dependents: string[], files: string[], uncertain: boolean }}
 */
function _dependencies(root) {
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
	let uncertain = pnp;
	const resolvePackage = _packageResolver();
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
	return { app: appReal, dependents: dependents.sort(), files, uncertain };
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
 * matching files under `src/`, whether a package the app depends on that
 * uses svelte-realtime has an offline configuration, and the files and
 * folders whose changes can change that answer. Under Yarn Plug'n'Play the
 * dependencies cannot be read, so they count as configuring the queue.
 * @param {string} root
 * @param {string[]} [additionalHtml] Framework templates read by the browser build
 * @returns {{ sourceFiles: string[], dependents: boolean, dependentFolders: string[], watchFiles: string[] }}
 */
export function _offlineUsage(root, additionalHtml = []) {
	const entries = [...new Set([join(resolve(root), 'index.html'), ...additionalHtml])];
	let sourceUncertain = entries.some(entry => _uncertainHtmlEntry(entry, root, additionalHtml.includes(entry)));
	const sourceFiles = _offlineSourceFiles(join(resolve(root), 'src'), false, undefined, () => { sourceUncertain = true; });
	const { app, dependents: dependentFolders, files, uncertain } = _dependencies(root);
	let dependents = uncertain || sourceUncertain;
	for (const directory of dependentFolders) {
		if (dependents) break;
		// A link inside the package can lead into the app and its build output.
		const skip = app === null ? undefined : (/** @type {string} */ real) => _within(app, real) && !_within(directory, real);
		if (_offlineSourceFiles(directory, true, skip, () => { dependents = true; }).length > 0) dependents = true;
	}
	return { sourceFiles, dependents, dependentFolders, watchFiles: [...files, ...entries] };
}

/**
 * Whether the project at `root` can configure the client offline queue.
 * @param {string} root
 * @returns {boolean}
 */
export function _projectUsesOffline(root) {
	const usage = _offlineUsage(root);
	return usage.sourceFiles.length > 0 || usage.dependents;
}
