// @ts-check
import { readFile } from 'node:fs/promises';

const RUNTIME_MARKER = 'const _SVELTE5_CLIENT = null;';
const RUNTIME_IMPORT = `import * as __srt from 'svelte/internal/client';
const _SVELTE5_CLIENT = {
	get: __srt.get, set: __srt.set, effect_tracking: __srt.effect_tracking,
	render_effect: __srt.render_effect, mutable_source: __srt.mutable_source,
	untrack: __srt.untrack, derived: __srt.derived, effect_root: __srt.effect_root
};`;
const SUPPLIED_MARKER = 'const _SUPPLIED = false;';
const SVELTE_MARKER = "import * as Svelte from 'svelte';";
const SVELTE_IMPORT = "import { untrack } from 'svelte/internal/client';\nconst Svelte = { untrack };";
const TRACKING_MARKER = 'const _EFFECT_TRACKING = null;';
const TRACKING_IMPORT = "import { effect_tracking as _EFFECT_TRACKING } from 'svelte/internal/client';";
const CURRENT_FILE_FILTER = /[\\/]client[\\/](?:current|snapshots|untrack)\.js(?:\?|$)/;

/**
 * Check whether a Vite module id refers to one of the files of `src/client/`
 * that read Svelte's client runtime.
 * @param {string} id
 * @returns {boolean}
 */
export function _isCurrentModule(id) {
	return typeof id === 'string' && CURRENT_FILE_FILTER.test(id);
}

/**
 * Inject the static Svelte 5 client runtime import into these files
 * so Svelte 5 Vite builds and dev servers resolve it synchronously at module
 * evaluation while Svelte 4 environments never reference the subpath.
 * @param {string} code
 * @returns {string | null}
 */
export function _writeSvelte5Client(code) {
	const replaced = code.replace(RUNTIME_MARKER, RUNTIME_IMPORT)
		.replace(SUPPLIED_MARKER, 'const _SUPPLIED = true;')
		.replace(TRACKING_MARKER, TRACKING_IMPORT)
		.replace(SVELTE_MARKER, SVELTE_IMPORT);
	return replaced === code ? null : replaced;
}

/**
 * Mirror the Svelte 5 client runtime transform inside Vite's dependency
 * optimizer (esbuild on Vite 5-7, rolldown on Vite 8) so pre-bundled
 * `svelte-realtime/client` receives the same synchronous import.
 * @param {Record<string, any>} config
 * @param {boolean} rolldown
 */
export function _injectSvelte5ClientInOptimizer(config, rolldown) {
	config.optimizeDeps ??= {};
	const optimizeDeps = config.optimizeDeps;
	if (rolldown) {
		const options = optimizeDeps.rolldownOptions ?? optimizeDeps.rollupOptions ?? {};
		const transform = options.transform ?? {};
		const define = transform.define ?? optimizeDeps.esbuildOptions?.define;
		const plugins = options.plugins === undefined ? [] : Array.isArray(options.plugins) ? options.plugins : [options.plugins];
		optimizeDeps.rolldownOptions = {
			...options,
			...(define === undefined ? {} : { transform: { ...transform, define } }),
			plugins: [...plugins, {
				name: 'svelte-realtime:svelte5-client',
				transform(/** @type {string} */ code, /** @type {string} */ id) {
					if (CURRENT_FILE_FILTER.test(id)) return _writeSvelte5Client(code);
				}
			}]
		};
		return;
	}
	const options = optimizeDeps.esbuildOptions ?? {};
	optimizeDeps.esbuildOptions = {
		...options,
		plugins: [...(options.plugins ?? []), {
			name: 'svelte-realtime:svelte5-client',
			/** @param {any} build */
			setup(build) {
				build.onLoad({ filter: CURRENT_FILE_FILTER, namespace: 'file' }, async (/** @type {{ path: string }} */ args) => {
					const code = await readFile(args.path, 'utf8');
					const replaced = _writeSvelte5Client(code);
					return replaced === null ? undefined : { contents: replaced, loader: 'js' };
				});
			}
		}]
	};
}
