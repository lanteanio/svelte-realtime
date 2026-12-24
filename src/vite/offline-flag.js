// @ts-check
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _offlineUsage, _scannedSourcePath } from './offline-usage.js';

/** The identifier the client modules read to know whether the queue is built in. */
export const OFFLINE_FLAG = '__SVELTE_REALTIME_OFFLINE__';

const FLAG_DECLARATION = "const _OFFLINE_BUILD = typeof " + OFFLINE_FLAG +
	" === 'undefined' || " + OFFLINE_FLAG + " !== false;";
const GUARD = '_OFFLINE_BUILD';
const GUARD_RE = new RegExp('(?<![\\w$.])' + GUARD + '(?![\\w$])', 'g');
// The value padded to the identifier's length keeps every line and column,
// so the module's source map stays valid without a new one.
const FLAG_VALUES = { true: 'true'.padEnd(GUARD.length, ' '), false: 'false'.padEnd(GUARD.length, ' ') };

/**
 * The client modules that read the flag, by file name below src/client/.
 * The optimizer plugin loads only these, so a dependency pre-bundle does not
 * read every file twice.
 */
export const OFFLINE_FLAG_FILES = ['connection.js', 'misc.js', 'rpc.js'];
const FLAG_FILE_FILTER = new RegExp('[\\\\/]client[\\\\/](?:' + OFFLINE_FLAG_FILES.map((name) => name.replace('.', '\\.')).join('|') + ')$');

/**
 * Write whether the queue is built in into a module that reads the flag, or
 * return null when it does not read it.
 * @param {string} code
 * @param {boolean} included
 * @returns {string | null}
 */
export function _writeOfflineFlag(code, included) {
	if (!code.includes(FLAG_DECLARATION)) return null;
	// Inlining at each branch also works without esbuild's minifier, as used
	// by the Vite 5-7 dependency optimizer.
	return code.replace(FLAG_DECLARATION, ' '.repeat(FLAG_DECLARATION.length))
		.replace(GUARD_RE, FLAG_VALUES[included ? 'true' : 'false']);
}

/**
 * Tell the dependency optimizer that the client leaves the queue out. Vite
 * runs plugin transforms on the pre-bundled client as well, so this is about
 * the bundle itself and its cache. Each optimizer hashes its plugin names,
 * so changing the queue decision also changes the pre-bundle's cache key
 * and browser URL.

 * @param {Record<string, any>} config The user config passed to the config hook
 * @param {boolean} rolldown
 */
export function _leaveOfflineOutOfOptimizer(config, rolldown) {
	config.optimizeDeps ??= {};
	const optimizeDeps = config.optimizeDeps;
	if (rolldown) {
		// Vite 8 reads rollupOptions only while rolldownOptions is unset, and an
		// esbuildOptions.define only while the rolldown define is unset, so both
		// carry over into what is set here.
		const options = optimizeDeps.rolldownOptions ?? optimizeDeps.rollupOptions ?? {};
		const transform = options.transform ?? {};
		const define = transform.define ?? optimizeDeps.esbuildOptions?.define;
		// Keep the list flat: vite-plugin-svelte finds its own entries in it by name.
		const plugins = options.plugins === undefined ? [] : Array.isArray(options.plugins) ? options.plugins : [options.plugins];
		optimizeDeps.rolldownOptions = {
			...options,
			...(define === undefined ? {} : { transform: { ...transform, define } }),
			plugins: [...plugins, {
				name: 'svelte-realtime:offline-left-out',
				transform(/** @type {string} */ code, /** @type {string} */ id) {
					if (FLAG_FILE_FILTER.test(id)) return _writeOfflineFlag(code, false);
				}
			}]
		};
		return;
	}
	const options = optimizeDeps.esbuildOptions ?? {};
	optimizeDeps.esbuildOptions = {
		...options,
		plugins: [...(options.plugins ?? []), {
			name: 'svelte-realtime:offline-left-out',
			/** @param {any} build */
			setup(build) {
				build.onLoad({ filter: FLAG_FILE_FILTER }, async (/** @type {{ path: string }} */ args) => {
					const code = await readFile(args.path, 'utf8');
					const replaced = _writeOfflineFlag(code, false);
					return replaced === null ? undefined : { contents: replaced, loader: 'js' };
				});
			}
		}]
	};
}


/** @param {string} directory @param {string} path */
function _inside(directory, path) {
	const nested = relative(directory, path);
	return nested !== '..' && !nested.startsWith('..' + sep) && !isAbsolute(nested);
}

/** @param {any} environment */
function _browserInputs(environment) {
	const build = environment.build;
	const bundled = build?.rolldownOptions?.input ?? build?.rollupOptions?.input;
	return [environment.input, bundled, build?.lib?.entry]
		.filter((entry) => entry !== undefined)
		.flatMap((entry) => entry && typeof entry === 'object' ? Object.values(entry) : [entry]);
}

const VALID_COMPONENT_EXTENSION = /^\.[^\\/]+$/;
const SVELTE_PLUGINS = new Set(['vite-plugin-sveltekit-setup', 'vite-plugin-svelte:config', 'vite-plugin-svelte']);

/** @param {any[]} plugins @returns {any[]} the options each Svelte plugin has published so far */
function _svelteOptions(plugins) {
	return plugins.filter((plugin) => SVELTE_PLUGINS.has(plugin?.name)).map((plugin) => plugin.api?.options)
		.filter((options) => options && typeof options === 'object' && !Array.isArray(options));
}

/** @param {any[]} plugins @returns {boolean} whether components may use `await` */
export function _svelteAsync(plugins) {
	return _svelteOptions(plugins).some((options) => options.compilerOptions?.experimental?.async === true);
}

/**
 * Whether a Svelte plugin is present and none has published its options.
 * vite-plugin-svelte 3 to 5 does so in its own configResolved hook, later
 * versions and SvelteKit do it before ours.
 * @param {any[]} plugins
 * @returns {boolean}
 */
export function _svelteOptionsPending(plugins) {
	return plugins.some((plugin) => SVELTE_PLUGINS.has(plugin?.name)) && !_svelteOptions(plugins).length;
}

/**
 * Collect extra Svelte component extensions configured by SvelteKit or
 * `@sveltejs/vite-plugin-svelte` (for example `.md` or `.svelte.md` with
 * mdsvex). Returns `unknown: true` when a Svelte plugin is present with an
 * unresolved or invalid extension list so the caller keeps the queue.
 * @param {any[]} plugins
 * @returns {{ extensions: string[], unknown: boolean }}
 */
function _svelteComponentExtensions(plugins) {
	/** @type {Set<string>} */
	const extensions = new Set();
	if (_svelteOptionsPending(plugins)) return { extensions: [], unknown: true };
	for (const { extensions: configured } of _svelteOptions(plugins)) {
		if (configured === undefined) continue;
		if (!Array.isArray(configured)) return { extensions: [], unknown: true };
		for (const ext of configured) {
			if (typeof ext !== 'string' || !VALID_COMPONENT_EXTENSION.test(ext) || ext.endsWith('.') || ext.includes('..')) {
				return { extensions: [], unknown: true };
			}
			// Base extensions (.svelte, .svx, .js, ...) are already scanned with
			// their own parsers; only add extra component extensions.
			if (!_scannedSourcePath('entry' + ext)) {
				if (!_scannedSourcePath('entry' + ext, [ext])) return { extensions: [], unknown: true };
				extensions.add(ext);
			}
		}
	}
	return { extensions: [...extensions], unknown: false };
}

/**
 * SvelteKit's browser entry wrappers are generated from its routes and hooks.
 * Treat only those exact entries as covered by the source scan.
 * @param {Record<string, any>} config
 * @param {string} root
 * @param {any[]} plugins
 * @returns {{ outsideSource: boolean, htmlEntries: string[], watch: boolean, componentExtensions: string[] }}
 */
export function _offlineBrowserInputs(config, root, plugins) {
	const source = resolve(root, 'src');
	const insideSource = (/** @type {string} */ name) => {
		const path = resolve(root, name);
		return _inside(source, path) && !relative(source, path).split(sep).some((part) => part.startsWith('.') || part === 'node_modules');
	};
	const browsers = Object.entries(config.environments ?? {})
		.filter(([name, env]) => env && (env.consumer === 'client' || (name === 'client' && env.consumer === undefined)))
		.map(([, env]) => env);
	if (!config.build?.ssr) browsers.push(config);
	const watch = browsers.some((env) => !!env.build?.watch);
	const kit2 = plugins.some((plugin) => plugin?.name === 'vite-plugin-sveltekit-compile');
	const setup = plugins.find((plugin) => plugin?.name === 'vite-plugin-sveltekit-setup');
	const options = setup?.api?.options;
	const kit = options?.kit ?? options;
	const htmlEntries = [];
	const { extensions: componentExtensions, unknown: unknownExtensions } = _svelteComponentExtensions(plugins);
	// A browser alias can hide configure() from the literal import scan. A
	// remapping of the canonical client id itself leaves that spelling visible.
	for (const browser of browsers) {
		const aliases = browser.resolve?.alias;
		if (!Array.isArray(aliases)) continue;
		for (const { find, replacement } of aliases) {
			if (find === 'svelte-realtime/client' || typeof replacement !== 'string') continue;
			// A prefix or capture can supply the client subpath and extension.
			const target = replacement.replace(/\\/g, '/').replace(/[?#].*|\$(?:&|\d+).*$/, '').replace(/\/(?:client(?:\.js)?)?$/, '');
			const src = fileURLToPath(new URL('../', import.meta.url));
			if (!target || /(?:^|\/)svelte-realtime(?:\/src)?$/.test(target) ||
				(isAbsolute(target) && (!relative(src, target) || !relative(dirname(src), target)))) {
				return { outsideSource: true, htmlEntries, watch, componentExtensions };
			}
		}
	}
	if (unknownExtensions) {
		return { outsideSource: true, htmlEntries, watch, componentExtensions: [] };
	}
	if (kit2 || setup) {
		const files = kit?.files;
		if (!files || [files.src, files.routes, files.params, files.lib, files.hooks?.client,
			files.hooks?.universal, files.serviceWorker, files.appTemplate]
			.some((path) => typeof path === 'string' && !insideSource(path)) ||
			(kit.moduleExtensions ?? ['.js', '.ts'])
				.some((extension) => !_scannedSourcePath('entry' + extension))) {
			return { outsideSource: true, htmlEntries, watch, componentExtensions };
		}
		if (typeof files.appTemplate === 'string') htmlEntries.push(resolve(root, files.appTemplate));
	}
	const inputs = new Set(browsers.flatMap(_browserInputs));
	const outside = [];
	for (const entry of inputs) {
		if (typeof entry !== 'string' || !insideSource(entry)) {
			outside.push(entry);
			continue;
		}
		const path = resolve(root, entry);
		if (/\.html?$/i.test(path)) htmlEntries.push(path);
		else if (!_scannedSourcePath(relative(source, path), componentExtensions) || !existsSync(path)) outside.push(entry);
	}
	if (!outside.length || !setup || typeof kit?.outDir !== 'string') return { outsideSource: outside.length > 0, htmlEntries, watch, componentExtensions };
	let runtime;
	try { runtime = resolve(dirname(createRequire(resolve(root, 'package.json')).resolve('@sveltejs/kit/package.json')), 'src/runtime/client'); }
	catch { return { outsideSource: true, htmlEntries, watch, componentExtensions }; }
	const generated = resolve(root, kit.outDir, options.kit ? 'generated/client-optimized' : 'generated/build/client-optimized');
	const runtimeEntries = options.kit ? ['entry.js', 'bundle.js'] : ['entry.js', 'bundle.js', 'payload.js'];
	const outsideSource = outside.some((entry) => {
		if (typeof entry !== 'string') return true;
		const path = resolve(root, entry);
		let actual = path;
		try { actual = realpathSync(path); } catch { /* Kit has yet to generate some entries */ }
		if (_inside(runtime, actual) && runtimeEntries.includes(relative(runtime, actual))) return false;
		if (!_inside(generated, path)) return true;
		return !/^(?:app\.js|nodes\/\d+\.js)$/.test(relative(generated, path).split(sep).join('/'));
	});
	return { outsideSource, htmlEntries, watch, componentExtensions };
}

/**
 * Whether the config belongs to Vitest's own Vite server. Child processes
 * inherit VITEST, so the variable alone would also match a `vite build` a
 * test starts.
 * @param {any} plugins The config's plugins option
 * @returns {boolean}
 */
export function _isVitest(plugins) {
	if (!process.env.VITEST) return false;
	/** @type {any[]} */
	const pending = [plugins];
	while (pending.length > 0) {
		const plugin = pending.pop();
		if (Array.isArray(plugin)) pending.push(...plugin);
		else if (plugin && typeof plugin.name === 'string' && (plugin.name === 'vitest' || plugin.name.startsWith('vitest:'))) return true;
	}
	return false;
}

/**
 * @typedef {{
 *   leftOut: boolean,
 *   reason: 'scan' | 'option' | null,
 *   scanned: boolean,
 *   sourceFiles: string[],
 *   dependents: boolean,
 *   dependentFolders: string[],
 *   watchFiles: string[],
 *   startup?: Parameters<typeof _offlineUsage>[2],
 *   htmlEntries: string[],
 *   componentExtensions: string[]
 * }} OfflineDecision
 */

/**
 * Whether the client leaves the offline queue out. `vite preview` builds
 * nothing and Vitest runs keep the queue, as does a watch build that keeps
 * one configuration for every rebuild, which could not take the queue back
 * in. Dev with watching disabled also keeps the queue. Otherwise
 * `realtime({ offline })` decides, then the scan of the
 * project. A custom build entry outside src/ cannot be inferred by the scan.
 * @param {{ option: boolean | undefined, command: string, isPreview: boolean, watch: boolean, devCanWatch?: boolean, vitest: boolean, root: string, outsideSource?: boolean, htmlEntries?: string[], componentExtensions?: string[], imports?: Set<string> }} input
 * @returns {OfflineDecision}
 */
export function _offlineDecision({ option, command, isPreview, watch, devCanWatch = true, vitest, root, outsideSource, htmlEntries = [], componentExtensions = [], imports }) {
	/** @type {OfflineDecision} */
	const keep = { leftOut: false, reason: null, scanned: false, sourceFiles: [], dependents: false, dependentFolders: [], watchFiles: [], htmlEntries, componentExtensions };
	if (isPreview || vitest) return keep;
	if (option === true) return keep;
	if (option === false) return { ...keep, leftOut: true, reason: 'option' };
	if (outsideSource || (command === 'build' && watch) || (command === 'serve' && !devCanWatch)) return keep;
	const startup = command === 'serve' ? { imports } : undefined;
	const usage = _offlineUsage(root, htmlEntries, startup, componentExtensions);
	if (startup) delete startup.imports;
	return { htmlEntries, componentExtensions, startup, leftOut: usage.sourceFiles.length === 0 && !usage.dependents, reason: 'scan', scanned: true, ...usage };
}
