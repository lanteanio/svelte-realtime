// @ts-check
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, relative, sep } from 'node:path';
import { debuglog } from 'node:util';
import { activeAdapter, flattenPlugins } from './adapter.js';
import { VIRTUAL_PREFIX, REGISTRY_ID, REGISTRY_PUBLIC_ID, DEVTOOLS_ID, DEVTOOLS_PUBLIC_ID, SERVER_ID, SERVER_PUBLIC_ID, SERVER_CALLS_ID, SERVER_CALLS_PUBLIC_ID } from './constants.js';
import { _fileCache, _codeCache, _warnedExports, _readCached, _readChangedSource } from './source-cache.js';
import { _writeTypeDeclarations } from './codegen-types.js';
import { _checkHooksFile, _buildTopicsRegistry, _generateRegistry, _needsPolicyImportResolution, _resolvePolicyImports, _resolveFile } from './codegen-registry.js';
import { _callNames, _generateSsrStubs, _starExportNames } from './codegen-ssr.js';
import { _opaqueSsrExports } from './opaque-ssr-exports.js';
import { _findInCode, _holdLiveImports } from './scanner.js';
import { _hasServerInit, _holdInit } from './hooks-exports.js';
import { _moduleExports, _liveSource } from './extract-options.js';
import { _generateServerCalls, _serverVariant, KIT_SERVER, SERVER_VARIANTS } from './codegen-server-calls.js';
import { _generateClientStubs, _separateExports } from './codegen-client.js';
import { _streamPartsHelper } from './stream-parts.js';
import { _reportUnreadExports } from './unread-exports.js';
import { _noticeOwnTopics } from './own-topics.js';
import { _guardStoreCalls } from './store-calls.js';
import { _routeNames } from './route-names.js';
import { _injectSvelte5ClientInOptimizer, _isCurrentModule, _writeSvelte5Client } from './svelte5-client.js';
import { _loadRegistryDirect, _hmrReloadRegistry, _loadServerModule, _serverModuleGraph, _serverEnvironment, _scopeHookReloads } from './hmr.js';
import { _respellUnder, _canonicalLiveFile, _externalizeRealtime, _isTestFile } from './paths.js';
import { _injectDevtools } from './devtools-inject.js';
import { _createRegistryQueue } from './registry-queue.js';
import { _includeGeneratedDeps, _generatedClientImports, CLIENT_DEPS, DEVTOOLS_DEPS, ADAPTER_CLIENT_DEPS } from './optimize-deps.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { _installedVersion, _runeSubpathError } from './svelte-version.js';
import { _offlineSourceFiles, _offlineUsage, _scannedSourcePath, _sourceUsesOffline } from './offline-usage.js';
import { _isVitest, _leaveOfflineOutOfOptimizer, _offlineBrowserInputs, _offlineDecision, _svelteOptionsPending, _writeOfflineFlag } from './offline-flag.js';

let _loadVite = () => import('vite');
const debug = debuglog('svelte-realtime');

/** @type {WeakSet<object>} */
const _wrappedSsrHot = new WeakSet();

/**
 * Vite's standalone dependency resolver runs only its alias and package
 * plugins. The package exports "." and "./server" already share one file,
 * but when the app aliases the server subpath its bare imports must follow.
 * Append after user aliases so an explicit bare alias still wins.
 * @param {import('vite').Alias[]} aliases
 */
function _mirrorServerAlias(aliases) {
	const entry = 'svelte-realtime/server';
	const alias = aliases.find(({ find }) => typeof find === 'string' ? find === entry : new RegExp(find).test(entry));
	if (alias) aliases.push({ ...alias, find: /^svelte-realtime$/, replacement: entry.replace(alias.find, alias.replacement) });
}

/**
 * Whether an alias of the app takes the place of a module.
 * @param {string | RegExp} find
 * @param {string} id
 */
const _matchesAlias = (find, id) => typeof find === 'string' ? id === find || id.startsWith(find + '/') : new RegExp(find.source, find.flags.replace(/[gy]/g, '')).test(id);

/**
 * Test seam for simulating Vite resolution failures during configResolved.
 * @param {(() => Promise<any>) | null} loader
 */
export function _setViteLoaderForTest(loader) {
	_loadVite = loader ?? (() => import('vite'));
}

/**
 * Vite plugin for svelte-realtime.
 * Resolves `$live/` imports to virtual modules with auto-generated client stubs.
 *
 * @param {import('../vite.js').SvelteRealtimeOptions} [options]
 * @returns {import('vite').Plugin}
 */
export default function svelteRealtime(options) {
	/** @type {string | undefined} */
	let alternate;
	const dir = options?.dir || 'src/live';
	const interval = options?.crdt?.reconcileIntervalMs;
	const reconcileIntervalMs = typeof interval === 'number' && Number.isFinite(interval) && interval >= 0
		? Math.min(interval, 2147483647) : undefined;
	/** @type {string} */
	let root = '';
	/** @type {string | null} */
	let configRoot = null;
	/** Whether Vitest runs the modules. */
	let testing = false;
	/** @type {string} */
	let liveDir = '';
	/** @type {boolean} */
	let isSsr = false;
	/** @type {string | undefined} */
	let devServerId;
	let restoreHookImports;
	/** @type {boolean} */
	let typedImports = options?.typedImports !== false;
	/** @type {boolean} */
	let devtools = options?.devtools !== false;
	const offlineOption = options?.offline;
	if (offlineOption !== undefined && typeof offlineOption !== 'boolean') {
		throw new Error('[svelte-realtime] realtime({ offline }): must be true, false or omitted');
	}
	// Decided after Vite merges its build and environment options,
	// and what the decision depends on.
	/** @type {import('./offline-flag.js').OfflineDecision} */
	let offline = { leftOut: false, reason: null, scanned: false, sourceFiles: [], dependents: false, dependentFolders: [], watchFiles: [], htmlEntries: [], componentExtensions: [] };
	let offlineReported = false;
	let isKitBuild = false;
	let missingDirReported = false;
	/** @type {boolean} */
	let isDev = false;
	let isBuild = false;
	/** @type {{ major: number, minor: number, version: string } | null} */
	let svelteVersion = null;
	let registryStarting = false;
	/** @type {ReturnType<typeof _buildTopicsRegistry> | undefined} */
	let topics;
	let watchingTopics = false;
	const enqueueRegistry = _createRegistryQueue();
	const streamParts = _streamPartsHelper();
	// How long the first requests of a dev server wait for the live handlers.
	const STARTUP_HOLD_MS = 10000;
	/**
	 * The live file a reported path names, spelled under liveDir, or null when
	 * the path lies outside it.
	 * @param {string} file
	 */
	const ownedLiveFile = (file) => _canonicalLiveFile(liveDir, resolve(root, file));
	/** @param {any} server @param {string} file @param {string} reported */
	const unusedSharedFile = (server, file, reported) => {
		if (!/\.shared\.[jt]s$/.test(file)) return false;
		// The combined graph also contains helpers imported only in the browser.
		const graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph;
		return ![file, resolve(root, reported)].some(path => graph.getModulesByFile(path.split(sep).join('/'))?.size);
	};
	/** @type {Map<string, string>} */
	const handledVersions = new Map();
	/**
	 * Vite watches a module under every spelling it was imported with, so on
	 * Windows one save or delete can arrive once per spelling, and an atomic
	 * rename can report one write as several events. Record the write (its
	 * mtime and content) of a live file, keyed by its liveDir spelling, and
	 * return it, or return null when that write was already handled. A later
	 * save has a new mtime even when its content is unchanged. A file that
	 * exists but cannot be read right now is never treated as handled.
	 * @param {string} file
	 * @param {string | undefined} [source]
	 * @returns {string | null}
	 */
	const claimVersion = (file, source) => {
		let version;
		try {
			const { mtimeMs } = statSync(file);
			version = mtimeMs + '\0' + (source ?? readFileSync(file, 'utf8'));
		} catch (error) {
			if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
				handledVersions.delete(file);
				return '\0unreadable';
			}
			version = '\0absent';
		}
		if (handledVersions.get(file) === version) return null;
		handledVersions.set(file, version);
		return version;
	};
	/**
	 * Forget a write whose reload did not succeed, so saving it again retries.
	 * @param {string} file
	 * @param {string} version
	 */
	const releaseVersion = (file, version) => {
		if (handledVersions.get(file) === version) handledVersions.delete(file);
	};
	/**
	 * Whether a hook runs for the server graph. Vite 6+ environments carry
	 * the consumer; older Vite passes `ssr` in the hook options.
	 * @param {any} context
	 * @param {{ ssr?: boolean } | undefined} hookOptions
	 * @returns {boolean}
	 */
	const serverGraph = (context, hookOptions) =>
		hookOptions?.ssr ?? (context?.environment ? context.environment.config?.consumer === 'server' : isSsr);
	/** @param {unknown} error */
	const reportRegistryFailure = (error) => {
		console.error('[svelte-realtime] Registry reload failed:', error instanceof Error ? error.message : String(error));
	};
	/**
	 * Follow what can configure the offline queue while the dev server runs,
	 * and restart the server when whether anything does changes, so it keeps
	 * serving the client the next build makes. Files under src/ are followed
	 * one change at a time. A change to the app's manifest, its workspace
	 * lockfile or a file inside a package that uses svelte-realtime scans the
	 * project again, and so does the watcher becoming ready, which covers
	 * changes made between the scan and the watcher's first look, such as
	 * during a restart. The watcher reports paths under Vite's root, which can
	 * differ from the spelled root through a junction or link, so both
	 * spellings count. Events apply in order; a file read empty while a write
	 * is under way is read again.
	 * @param {any} server
	 */
	const watchOfflineSource = (server) => {
		const started = offline;
		const projectRoot = root;
		const spelled = resolve(configRoot || projectRoot, 'src');
		let real = spelled;
		try { real = realpathSync(spelled); } catch { /* src/ may not exist yet */ }
		const sourceDirs = [...new Set([spelled, resolve(root, 'src'), real])];
		/** @param {string} path */
		const key = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
		const matching = new Set(started.sourceFiles.map(key));
		let dependents = started.dependents;
		let dependentFolders = started.dependentFolders;
		let watchPaths = started.watchFiles;
		let watchFiles = new Set(watchPaths.map(key));
		const keeps = () => matching.size > 0 || dependents;
		const decided = keeps();
		let restarting = false;
		/** @type {Promise<void>} */
		let applied = Promise.resolve();
		/**
		 * @param {string} folder
		 * @param {string} path
		 */
		const within = (folder, path) => {
			const inside = relative(folder, path);
			return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
		};
		// Vite already watches the project root, including files created after
		// startup. Adding a child separately can interfere with chokidar's
		// initial directory read. Only add external files and dependencies,
		// once per watcher.
		const added = new Set();
		const watch = () => {
			for (const path of [...watchPaths.filter((file) => !within(projectRoot, file) && !within(root, file)), ...dependentFolders]) {
				const entry = key(path);
				if (added.has(entry)) continue;
				added.add(entry);
				server.watcher.add?.(path);
			}
		};
		/** @param {typeof started.startup} [snapshot] */
		const rescan = (snapshot) => {
			const usage = _offlineUsage(projectRoot, started.htmlEntries, snapshot, started.componentExtensions);
			matching.clear();
			for (const file of usage.sourceFiles) matching.add(key(file));
			dependents = usage.dependents;
			dependentFolders = usage.dependentFolders;
			watchPaths = usage.watchFiles;
			watchFiles = new Set(watchPaths.map(key));
			watch();
		};
		watch();
		/**
		 * Restart when the project no longer matches what the server was
		 * started with. Vite reports a restart it could not complete by
		 * logging it and keeping the running server, watcher included; that
		 * server keeps its decision, and the next change tries again.
		 * @param {(keeps: boolean) => string} message
		 */
		const restartIfChanged = async (message) => {
			if (restarting || keeps() === decided) return;
			restarting = true;
			server.config.logger.info('[svelte-realtime] ' + message(keeps()));
			const watcher = server.watcher;
			/** @type {unknown} */
			let failure = null;
			try { await server.restart(); } catch (error) { failure = error; }
			if (failure === null && server.watcher !== watcher) return;
			restarting = false;
			// A failed restart can have run config() on this same plugin again.
			offline = started;
			console.error('[svelte-realtime] Could not restart the dev server after an offline queue change:', failure ?? 'Vite kept the running server; see its error above.');
		};
		/**
		 * The path below src/, with forward slashes, or null outside it.
		 * @param {string} reported
		 */
		const below = (reported) => {
			const file = resolve(root, reported);
			for (const directory of sourceDirs) {
				const inside = relative(directory, file);
				if (inside && !inside.startsWith('..') && !isAbsolute(inside)) return inside.split(sep).join('/');
			}
			return null;
		};
		/**
		 * @param {string} event
		 * @param {string} reported
		 */
		const apply = async (event, reported) => {
			const inside = below(reported);
			const file = resolve(root, reported);
			if (inside === null || watchFiles.has(key(file))) {
				let realFile = file;
				try { realFile = realpathSync(file); } catch { /* removed */ }
				if (!watchFiles.has(key(file)) && !watchFiles.has(key(realFile)) && !dependentFolders.some((folder) => within(folder, realFile))) return;
				rescan();
				return restartIfChanged((keeps) => keeps
					? 'The dependencies now configure the offline queue; restarting the dev server to include it.'
					: 'The dependencies no longer configure the offline queue; restarting the dev server to leave it out.');
			}
			const hadSource = matching.size > 0;
			if (event === 'unlinkDir') {
				const prefix = key(inside) + '/';
				for (const file of [...matching]) if (file.startsWith(prefix)) matching.delete(file);
			} else {
				if (!_scannedSourcePath(inside, started.componentExtensions)) return;
				const source = event === 'unlink' ? undefined : await _readChangedSource(file);
				if (source !== undefined && _sourceUsesOffline(file, source, started.componentExtensions)) matching.add(key(inside));
				else if (source !== undefined || event === 'unlink') matching.delete(key(inside));
				else matching.add(key(inside));
			}
			// A source hit deferred the rest of the scan, including dependencies.
			if (hadSource && !matching.size) rescan();
			return restartIfChanged((keeps) => keeps
				? 'src/' + inside + ' configures the offline queue; restarting the dev server to include it.'
				: 'src/' + inside + ' changed and no file under src/ configures the offline queue any more; restarting the dev server to leave it out.');
		};
		/**
		 * @param {string} reported
		 * @param {() => Promise<void> | void} step
		 */
		const enqueue = (reported, step) => {
			applied = applied.then(step).catch((error) => {
				console.error('[svelte-realtime] Could not read ' + reported + ' to check its offline queue configuration:', error);
			});
		};
		for (const event of ['add', 'change', 'unlink', 'unlinkDir']) {
			server.watcher.on(event, (/** @type {string} */ reported) => enqueue(reported, () => apply(event, reported)));
		}
		const ready = () => enqueue(projectRoot, async () => {
			const snapshot = started.startup;
			started.startup = undefined;
			if (started.sourceFiles.length && matching.has(key(started.sourceFiles[0]))) {
				const file = resolve(spelled, started.sourceFiles[0]);
				const source = await _readChangedSource(file);
				if (source !== undefined && _sourceUsesOffline(file, source, started.componentExtensions)) return;
			}
			rescan(snapshot);
			return restartIfChanged((keeps) => 'Files changed while the dev server started; restarting it to ' + (keeps ? 'include' : 'leave out') + ' the offline queue.');
		});
		// Vite creates its watcher before this hook runs, so it may be ready.
		if (server.watcher._readyEmitted === true) ready();
		else server.watcher.once?.('ready', ready);
	};

	return {
		name: 'svelte-realtime',
		enforce: 'pre',

		configResolved: function configResolved(config, waited = false) {
			// Vite calls every plugin's hook before it awaits one, so a Svelte plugin
			// listed after this one has published its extensions a turn later.
			if (!waited && _svelteOptionsPending(config.plugins ?? [])) {
				return Promise.resolve().then(() => configResolved.call(this, config, true));
			}
			topics = undefined;
			watchingTopics = false;
			_fileCache.clear();
			_codeCache.clear();
			_warnedExports.clear();
			const selected = activeAdapter(config.plugins ?? [], config.command === 'build', { define: config.define, root: config.root });
			if (selected && selected !== (alternate ?? 'svelte-adapter-uws')) {
				throw new Error('[svelte-realtime] SvelteKit resolved ' + selected + ' after Vite selected ' +
					(alternate ?? 'svelte-adapter-uws') + '. Add the matching ' + selected + '/vite plugin beside realtime().');
			}
			// SvelteKit imports routes under the root as the user spelled it, and
			// so does svelte-adapter-uws for hooks in development. Vite 8 realpaths
			// its own root, which on Windows can change the drive letter's case. A
			// live module imported under both spellings would run twice and split
			// server state, so follow the user's spelling when only case differs.
			root = config.root;
			if (process.platform === 'win32' && configRoot && configRoot.split(sep).join('/').toLowerCase() === root.split(sep).join('/').toLowerCase()) {
				root = configRoot;
			}
			liveDir = resolve(root, dir);
			isSsr = !!config.build?.ssr;
			streamParts.ssr = isSsr;
			// Who uses the streams a library exports is not part of its build. An
			// alias can put a `live` with other defaults behind our entry, or a
			// client that has only the exports of the whole one.
			streamParts.whole = !!config.build?.lib || [config.resolve?.alias, config.environments?.client?.resolve?.alias, config.environments?.ssr?.resolve?.alias]
				.some(aliases => Array.isArray(aliases) && aliases.some(({ find }) => ['svelte-realtime', 'svelte-realtime/server', 'svelte-realtime/client'].some(entry => _matchesAlias(find, entry))));
			isDev = config.command === 'serve';
			isBuild = config.command === 'build';
			testing = _isVitest(config.plugins);
			if (isDev) {
				for (const aliases of new Set([config.resolve?.alias, config.environments?.client?.resolve?.alias])) {
					if (Array.isArray(aliases)) _mirrorServerAlias(aliases);
				}
			}
			isKitBuild = config.command === 'build' && !!config.plugins?.some(plugin => plugin?.name === 'vite-plugin-sveltekit-compile');
			const { outsideSource, htmlEntries, watch, componentExtensions } = _offlineBrowserInputs(config, root, config.plugins ?? []);
			const deps = isDev && !config.isPreview && config.optimizeDeps;
			const imports = deps && !deps.noDiscovery && deps.disabled !== true && deps.disabled !== 'dev' ? new Set() : undefined;
			offline = _offlineDecision({
				imports,
				option: offlineOption,
				command: config.command,
				isPreview: !!config.isPreview,
				watch,
				devCanWatch: config.server?.watch !== null,
				outsideSource,
				htmlEntries,
				componentExtensions,
				vitest: _isVitest(config.plugins),
				root
			});
			if (offline.leftOut && isDev) {
				// Resolved before Vite hashes optimizer plugins or starts a dev scan.
				// @ts-ignore Vite 8 passes a Rolldown context, Vite 5-7 do not.
				_leaveOfflineOutOfOptimizer(config, !!this?.meta?.rolldownVersion);
			}
			svelteVersion = _installedVersion(root);
			if (isDev && !config.isPreview && svelteVersion?.major === 5) {
				// @ts-ignore Vite 8 passes a Rolldown context, Vite 5-7 do not.
				_injectSvelte5ClientInOptimizer(config, !!this?.meta?.rolldownVersion);
			}
			// Vite otherwise discovers these client entries on the first page
			// load and reloads the page once for each, which can abort the
			// first navigation. Runs before the warning cache is cleared, so
			// generating the client modules here leaves no warning recorded.
			if (isDev && !config.isPreview && config.optimizeDeps) {
				const provider = alternate;
				/** @param {string} id */
				const resolveAdapter = id => provider ? id.replace(/^svelte-adapter-uws\//, provider + '/') : id;
				_includeGeneratedDeps(config.root, config.optimizeDeps, !!config.resolve?.preserveSymlinks, devtools ? DEVTOOLS_DEPS : CLIENT_DEPS, () => {
					if (!offline.scanned && imports) _offlineSourceFiles(resolve(root, 'src'), { mode: 'imports', imports, componentExtensions });
					return [..._generatedClientImports(liveDir, dir, reconcileIntervalMs, svelteVersion), ...(imports ?? [])].map(resolveAdapter);
				}, ADAPTER_CLIENT_DEPS.map(resolveAdapter));
			}
			_warnedExports.clear();
			// Vite resolves the configuration once per environment; say it once.
			if (offline.leftOut && !isSsr && !offlineReported) {
				offlineReported = true;
				debug('Offline queue left out of the client: ' + (offline.reason === 'scan'
					? 'no file under src/ or in a dependency that uses svelte-realtime configures it.'
					: 'realtime({ offline: false }).'));
			}

			// Vite 6+ resolves SSR options per environment. Vite 5 keeps them on ssr,
			// and merging ssr.external: true with a plugin's ssr.external: [] yields [true].
			const ssr = config.environments?.ssr?.resolve ?? config.ssr;
			const allExternal = ssr?.external === true || (
				Array.isArray(ssr?.external)
				&& ssr.external.some((entry) => /** @type {unknown} */ (entry) === true)
				&& !ssr.external.includes('svelte-realtime/server')
				&& !ssr.external.includes('svelte-realtime')
			);
			const noExternal = ssr?.noExternal;
			if (isDev && !config.isPreview && allExternal && noExternal && !(Array.isArray(noExternal) && noExternal.length === 0)) {
				const warnSsrConflict = () => {
					config.logger?.warnOnce?.('[svelte-realtime] Vite ssr.external is true and ssr.noExternal matches svelte-realtime. The development server can load a separate live registry and report missing live functions. Set ssr.external to an array containing \'svelte-realtime/server\' (this always works even when another plugin or environments.ssr.resolve sets noExternal), or remove the matching noExternal rule.');
				};
				if (noExternal === true || (Array.isArray(noExternal) && noExternal.some((entry) => /** @type {unknown} */ (entry) === true))) {
					warnSsrConflict();
					return;
				}
				return Promise.resolve().then(() => _loadVite()).then((vite) => {
					if (typeof vite?.createFilter !== 'function') return;
					// Vite tests noExternal against the package name, even for a subpath.
					if (!vite.createFilter(undefined, structuredClone(noExternal), { resolve: false })('svelte-realtime')) {
						warnSsrConflict();
					}
				}).catch(() => {});
			}
		},

		onLog(_level, log) {
			// The generated modules import themselves on purpose, see _generateSsrStubs.
			if (log.code === 'CIRCULAR_DEPENDENCY' && log.ids?.length === 2 && log.ids[0] === log.ids[1] && log.ids[0].startsWith(VIRTUAL_PREFIX)) return false;
		},

		buildStart(options) {
			// Kit 2 may select its SSR inputs after the early resolver runs.
			// Kit 3 shares this plugin between multiple build environments.
			// Inspect the final inputs so both produce exactly one registry.
			const serverBuild = this.environment ? this.environment.name === 'ssr' : isSsr;
			if (!isDev && serverBuild && options?.input?.['__live-registry'] !== REGISTRY_ID) {
				this.emitFile({ type: 'chunk', id: REGISTRY_ID, fileName: '__live-registry.js' });
			}
			// Optimizer discovery may have read a live module before the
			// watcher started. Keep edits from that interval visible to warmup.
			_fileCache.clear();
			_codeCache.clear();
			_warnedExports.clear();
			if (!existsSync(liveDir)) {
				// Kit 2 creates a separate plugin for the client build. Report
				// the missing directory in Kit's server build only.
				if (missingDirReported || (isKitBuild && !isSsr && this.environment?.name !== 'ssr')) return;
				missingDirReported = true;
				console.warn(
					`[svelte-realtime] Plugin loaded but no live modules found in ${dir}/\n  See: https://svti.me/start`
				);
			} else {
				// With an HTTP server the listening hook enumerates the final
				// files, including changes made while Vite was starting.
				if (typedImports && !registryStarting) {
					_writeTypeDeclarations(liveDir, dir);
				}
				_checkHooksFile(root, liveDir, dir);
			}
		},

		configEnvironment(name, config, env) {
			if (name !== 'ssr' || alternate) return;
			// Vite 8 passes a context with the bundler version; Vite 6 passes none.
			const key = this?.meta?.rolldownVersion || config.build?.rolldownOptions ? 'rolldownOptions' : 'rollupOptions';
			// Vite 8 reads rollupOptions only while rolldownOptions is unset, so
			// returning rolldownOptions carries the legacy options along.
			const legacy = key === 'rolldownOptions' && !config.build?.rolldownOptions ? config.build?.rollupOptions : undefined;
			const output = legacy ? { ...legacy } : { external: config.build?.[key]?.external };
			_externalizeRealtime(output);
			// Vite 6 can share build options between environments. Return a new
			// object so the SSR external list cannot leak into the client build.
			// In dev, also exclude the bare and server entries from SSR dep
			// optimization so SSR-optimized dependencies keep importing the single
			// external Node runtime instead of failing on the virtual SERVER_ID or
			// bundling a split server copy.
			return {
				build: { [key]: output },
				...(env?.command === 'serve' ? { optimizeDeps: { exclude: ['svelte-realtime', 'svelte-realtime/server'] } } : {})
			};
		},

		resolveId(id, importer, resolveOptions) {
			if (id === DEVTOOLS_PUBLIC_ID || id === DEVTOOLS_ID) return DEVTOOLS_ID;
			// The registry is server-only: it enumerates every
			// registered RPC / stream / cron / webhook path and its module URLs
			// disclose the dev machine's absolute paths, so it must never
			// resolve for the client graph - an anonymous HTTP client of a dev
			// server could otherwise fetch it. Mirrors the transform gate below.
			// The server re-export module is server-only too.
			const ssr = serverGraph(this, resolveOptions);
			// Only runtime SSR needs the private re-export for its shared Node
			// registry. Scans and client imports need a public entry and must
			// still pass through the application's aliases for that entry.
			if (isDev && id === 'svelte-realtime') {
				if (ssr && !resolveOptions?.scan) return SERVER_ID;
				return this.resolve('svelte-realtime/server', importer, { ...resolveOptions, skipSelf: true });
			}
			if (id === REGISTRY_ID || id === REGISTRY_PUBLIC_ID) return ssr ? REGISTRY_ID : null;
			if (id === SERVER_ID || id === SERVER_PUBLIC_ID) return ssr ? SERVER_ID : null;
			if (id === SERVER_CALLS_ID || id === SERVER_CALLS_PUBLIC_ID) return ssr ? SERVER_CALLS_ID : null;
			if (id.startsWith('$live/')) {
				const modulePath = id.slice(6); // strip '$live/'
				// Shared helper modules (e.g. board.shared.js) are plain modules the app
				// imports on both sides; resolve them to the real file on disk so their
				// non-live exports pass through untouched - no client stub, and no false
				// not-wrapped-in-live() scan. Strip a trailing .js/.ts so _resolveFile finds it.
				if (/\.shared(\.[jt]s)?$/.test(modulePath)) {
					const real = _resolveFile(liveDir, modulePath.replace(/\.[jt]s$/, ''));
					if (real) return real;
				}
				const file = _resolveFile(liveDir, modulePath);
				// A test mocks the module under the id that it has for the test
				// file, so under Vitest every importer gets that one.
				const variant = ssr && !testing ? _serverVariant(importer, resolve(root, 'src').split(sep).join('/'), liveDir.split(sep).join('/')) : '';
				if (file && variant === '?live') warnLiveImport(importer.split('?')[0], id, file);
				if (file) return VIRTUAL_PREFIX + relative(liveDir, file).split(sep).join('/').replace(/\.(?:[jt]s|mjs)$/, '') + variant;
				return VIRTUAL_PREFIX + modulePath + variant;
			}
			return null;
		},

		load(id, loadOptions) {
			const ssr = serverGraph(this, loadOptions);
			if (id === DEVTOOLS_ID) {
				return isDev && devtools ? "import { __devtools } from 'svelte-realtime/client';\nif (__devtools) window.__svelte_realtime_devtools = __devtools;\nimport('svelte-realtime/devtools');" : '';
			}
			if (id === SERVER_ID) return ssr ? "export * from 'svelte-realtime/server';" : null;
			if (id === SERVER_CALLS_ID) {
				if (!ssr) return null;
				// Vite throws for a SvelteKit whose package does not export the module.
				return Promise.resolve().then(() => this.resolve(KIT_SERVER)).catch(() => null)
					.then(found => _generateServerCalls(found ? _installedVersion(root, '@sveltejs/kit') : null));
			}

			// Registry module (server graph only).
			if (id === REGISTRY_ID) {
				// This gate - not the resolveId one - is what actually closes client
				// access. Vite skips resolveId whenever a module node already exists
				// in that environment's graph, so a stale client-graph node (or an
				// /@id/-prefixed or query-suffixed request) can carry the id straight
				// here. Do not drop this as redundant.
				if (!ssr) return null;
				if (!watchingTopics || topics === undefined) topics = _buildTopicsRegistry(resolve(root, 'src'), liveDir);
				const watch = file => this.addWatchFile?.(file);
				if (!_needsPolicyImportResolution(liveDir) || typeof this.resolve !== 'function') return _generateRegistry(liveDir, dir, topics, isDev, watch);
				return _resolvePolicyImports(liveDir, async (specifier, importer) => {
					try {
						const found = await this.resolve(specifier, importer, { skipSelf: false });
						return found && !found.external ? found.id.split('?')[0] : null;
					} catch { return null; }
				}).then(paths => _generateRegistry(liveDir, dir, topics, isDev, watch, paths));
			}

			// $live/ virtual module
			if (id.startsWith(VIRTUAL_PREFIX)) {
				let [modulePath, from = testing ? 'test' : ''] = id.slice(VIRTUAL_PREFIX.length).split('?');
				const filePath = _resolveFile(liveDir, modulePath);

				if (!filePath || _isTestFile(filePath)) {
					this.error(realtimeErrorMessage(
						REALTIME_ERROR_IDS.LIVE_RESOLVE,
						modulePath + (filePath ? ' - a file named *.test or *.spec is a test and never a live module. Rename it, or import from another module' : ' - file not found in ' + dir + '/')
					));
					return null;
				}
				modulePath = relative(liveDir, filePath).split(sep).join('/').replace(/\.(?:[jt]s|mjs)$/, '');

				/** @param {string | null} code */
				const separate = (code) => {
					const parts = code !== null && isBuild ? _separateExports(code, modulePath) : null;
					return parts ? { code: (from === 'calls' || from === 'views' ? parts[from] : undefined) ?? parts.rest, moduleSideEffects: false } : code;
				};
				// Code gen cache: avoid re-parsing when source content hasn't changed
				const lean = !ssr && streamParts.active(this);
				const cacheKey = (ssr ? 'ssr:' + from + ':' : lean ? 'lean:' : 'client:') + filePath;
				const source = _readCached(filePath);
				const cached = _codeCache.get(cacheKey);
				// An imported value can change without this file changing. Recheck
				// those exports; direct declarations keep the generated-code cache.
				const externalSource = ssr && [...source.matchAll(/\bfrom\s*(['"])([^'"]+)\1/g)].some(([, , specifier]) => specifier !== 'svelte-realtime/server');
				if (cached && cached.content === source && (ssr ? !externalSource : cached.reconcileIntervalMs === reconcileIntervalMs)) {
					return ssr ? cached.code : separate(cached.code);
				}

				/**
				 * The source file an import leads to, or null when Vite finds none.
				 * @param {string} from
				 * @param {string} [importer]
				 */
				const sourceOf = async (from, importer = filePath) => {
					const found = await this.resolve(from, importer, { skipSelf: false }); // $live/... is known to this plugin only
					if (!found || found.external) return null;
					const id = found.id.split('?')[0];
					return id.startsWith(VIRTUAL_PREFIX) ? _resolveFile(liveDir, id.slice(VIRTUAL_PREFIX.length)) : id;
				};

				if (ssr) {
					const guarded = (code) => {
						if (typeof this.error !== 'function') {
							_codeCache.set(cacheKey, { content: source, code, reconcileIntervalMs });
							return code;
						}
						const known = new Set([...code.matchAll(/export \{ [\w$]+ as ([\w$]+) \};/g)].map(match => match[1]));
						for (const match of code.matchAll(/export \{ ([^{}]+) \} from "\$live\/[^\"]+";/g)) {
							for (const name of match[1].split(', ')) known.add(name);
						}
						const listed = _moduleExports(source);
						if (listed.stars.length === 0 && listed.names.every(name => known.has(name))) {
							_codeCache.set(cacheKey, { content: source, code, reconcileIntervalMs });
							return code;
						}
						return _opaqueSsrExports(source, filePath, async (specifier, importer) => {
							const target = await sourceOf(specifier, importer);
							if (target) this.addWatchFile(target);
							return target;
						}).then(values => {
							for (const [name, unsafe] of values) if (unsafe && !known.has(name)) {
								this.error(`[svelte-realtime] ${dir}/${modulePath}: export '${name}' may be a live endpoint, but its server import has no refusal stub. Declare the live call directly in this file, in a named const.`);
							}
							_codeCache.set(cacheKey, { content: source, code, reconcileIntervalMs });
							return code;
						});
					};
					const { names, stars } = isDev ? _moduleExports(source) : { names: this.meta?.rolldownVersion ? [] : null, stars: [] };
					// Names that come from other files can change without this one, so that code
					// is not cached, and Vite asks for it again when one of these files changes.
					if (names && stars.length > 0) {
						return _starExportNames(stars, filePath, async (from, importer) => {
							const path = await sourceOf(from, importer);
							if (path) this.addWatchFile(path);
							return path;
						}).then(passed => guarded(_generateSsrStubs(filePath, modulePath, dir, from, [...names, ...passed])));
					}
					const code = _generateSsrStubs(filePath, modulePath, dir, from, names);
					return guarded(code);
				}
				/** @param {Set<string>} [reported] */
				const generate = (reported) => {
					const code = _generateClientStubs(filePath, modulePath, dir, reconcileIntervalMs, reported, lean);
					const runeError = _runeSubpathError(code, modulePath, svelteVersion);
					if (runeError) {
						this.error(runeError);
						return null;
					}
					_codeCache.set(cacheKey, { content: source, code, reconcileIntervalMs });
					return code;
				};
				// Only an export this file does not settle needs to ask Vite where
				// its imports lead; every other module is generated right here.
				const reporting = _reportUnreadExports(source, dir + '/' + modulePath, sourceOf);
				return reporting ? reporting.then(generate).then(separate) : separate(generate());
			}

			return null;
		},

		transform(code, id, options) {
			// The client modules that read the offline flag get its value here,
			// in development and builds alike, wherever they are served from:
			// the app's own copy, a linked checkout, a dependency left out of
			// pre-bundling, or the pre-bundle itself. The server graph keeps the
			// queue, as the production server does, which loads svelte-realtime
			// from node_modules. Writing the value either way leaves nothing for
			// a define or a global to decide.
			const replaced = _writeOfflineFlag(code, serverGraph(this, options) || !offline.leftOut);
			if (replaced !== null) return { code: replaced, map: null };
			if (svelteVersion?.major === 5 && _isCurrentModule(id) && !serverGraph(this, options)) {
				const injected = _writeSvelte5Client(code);
				if (injected !== null) return { code: injected, map: null };
			}
			if (isDev && !testing && !serverGraph(this, options) && !id.includes('/node_modules/') && !id.startsWith('\0')) {
				const file = relative(root, id.split('?')[0]).split(sep).join('/');
				// The page asks for its modules once the hooks have run.
				if (!file.startsWith('../')) void _noticeOwnTopics(code, file, async () => (await import('../server/state.js')).state.authorizeWireSubscribe);
			}
			let guarded = _guardStoreCalls(code, id, liveDir, dir);
			if (serverGraph(this, options)) {
				const names = _routeNames(code, id, liveDir, dir);
				if (names) return { code: names[0] + (guarded?.code ?? code) + names[1], map: guarded?.map ?? null };
			}
			// Co-locate the live registry with the WebSocket hooks module in
			// dev. svelte-adapter-uws loads src/hooks.ws.* via ssrLoadModule and
			// binds its `message` handler to whatever `svelte-realtime/server`
			// instance that load produced. On a cold `npm run dev`, Vite's
			// first-run dependency optimization tears down and rebuilds the SSR
			// module graph, so the registry load fired on the server's
			// 'listening' event can land in a DIFFERENT `svelte-realtime/server`
			// instance than the one the adapter's `message` reads - leaving the
			// registry empty and every RPC / stream failing with "no such live
			// function registered" until a restart with a warm cache. Importing
			// the registry FROM the hooks module makes it a dependency in the
			// exact same graph, so the handler and its registrations always share
			// one instance - the first `npm run dev` behaves identically to every
			// one after it. Production builds package the registry as its own
			// SSR chunk (config() for Kit 2, buildStart() for Kit 3), so a build
			// only learns here when the init hook has ended.
			// Only the server (SSR) graph loads hooks.ws; gating on ssr keeps
			// the server-side registry import out of any client bundle even if
			// a client module ever pulled the hooks file in.
			if (!serverGraph(this, options)) return guarded;
			const clean = id.split('?')[0].split(sep).join('/');
			// Scope to THIS project's src/hooks.ws.{js,ts,mjs} (root-anchored so a
			// sibling package's hooks file in a monorepo is never rewritten with
			// our registry). Mirrors the .js/.ts/.mjs set the adapter discovers.
			// Windows may report the root under another drive-letter case.
			const rootNorm = root.split(sep).join('/');
			const inRoot = _respellUnder(rootNorm, clean, '/');
			if (!inRoot) return guarded;
			const hooksPath = inRoot.slice(rootNorm.endsWith('/') ? rootNorm.length : rootNorm.length + 1);
			if (!testing && hooksPath.startsWith('src/') && /\.[cm]?[jt]s$/.test(hooksPath)) {
				const held = _holdLiveImports(guarded?.code ?? code);
				if (held !== null) guarded = { code: held, map: null };
			}
			// SvelteKit runs this init with the first request in development. Live
			// files that use what it prepares wait for it.
			if (isDev && !testing && /^src\/hooks\.server(?:\/index)?\.(?:js|ts)$/.test(hooksPath)) {
				const held = _holdInit(guarded?.code ?? code, clean, false, '__holdForServerInit');
				return held === null ? guarded : { code: held, map: null };
			}
			if (!/^src\/hooks\.ws\.(?:js|ts|mjs)$/.test(hooksPath)) return guarded;
			const held = _holdInit(guarded?.code ?? code, clean, isDev);
			if (!isDev) return held === null ? guarded : { code: held, map: null };
			if (code.includes(REGISTRY_PUBLIC_ID)) return guarded;
			const expected = !testing && _hasServerInit(root) ? "import { __expectServerInit as $expectServerInit } from 'svelte-realtime/server'; $expectServerInit(); " : '';
			return { code: `import '${REGISTRY_PUBLIC_ID}'; ` + expected + '\n' + (held ?? guarded?.code ?? code), map: null };
		},

		config(config, { command, isPreview }) {
			const plugins = /** @type {any[]} */ (config.plugins ?? []).flat(Infinity);
			/** @param {any[]} entries */
			const configure = (entries) => {
				const selected = activeAdapter(entries, command === 'build', { pending: true });
				alternate = selected && selected !== 'svelte-adapter-uws' ? selected : undefined;
				// The root SvelteKit and svelte-adapter-uws use: the configured one
				// or the working directory, as the user spelled it.
				configRoot = config.root ? resolve(config.root) : process.cwd();
				offlineReported = false;
				missingDirReported = false;
				if (command === 'serve' && !alternate) {
					// Keep the server's mutable registry on one Node instance. SSR
					// optimization can change the version query of unbundled package
					// files, leaving old hooks attached to a different runtime.
					config.ssr ??= {};
					if (config.ssr.external !== true) {
						config.ssr.external = [...new Set([...(config.ssr.external ?? []), 'svelte-realtime/server'])];
					}
					config.ssr.optimizeDeps ??= {};
					config.ssr.optimizeDeps.exclude = [...new Set([...(config.ssr.optimizeDeps.exclude ?? []), 'svelte-realtime', 'svelte-realtime/server'])];
				}
				// During SSR build, inject the registry as an additional input
				if (command === 'build' && config.build?.ssr) {
					config.build.rollupOptions ??= {};
					const input = config.build.rollupOptions.input;
					if (typeof input === 'object' && !Array.isArray(input)) {
						input['__live-registry'] = REGISTRY_ID;
					} else if (Array.isArray(input)) {
						const obj = {};
						for (let i = 0; i < input.length; i++) obj[`entry${i}`] = input[i];
						obj['__live-registry'] = REGISTRY_ID;
						config.build.rollupOptions.input = obj;
					} else if (typeof input === 'string') {
						config.build.rollupOptions.input = { index: input, '__live-registry': REGISTRY_ID };
					} else {
						config.build.rollupOptions.input = { '__live-registry': REGISTRY_ID };
					}

					// Keep svelte-realtime imports as bare specifiers so the registry
					// and ws-handler resolve to the same Node module instance at runtime.
					// Without this, Vite rewrites the import to a chunk-relative path,
					// creating a separate module instance with its own registry Map.
					if (!alternate) _externalizeRealtime(config.build.rollupOptions);
				}
				// The bundler's own plugins run after Svelte has compiled the components.
				const named = 'rolldownOptions' in (config.build ?? {}) || (this?.meta?.rolldownVersion && !config.build?.rollupOptions) ? 'rolldownOptions' : 'rollupOptions';
				const build = command === 'build' ? { build: { [named]: { plugins: [streamParts.plugin] } } } : undefined;
				if (alternate) {
					// Let Vite resolve both browser and server imports. Externalizing
					// Realtime would leave Node to resolve the default provider.
					return {
						...build,
						resolve: { alias: [{ find: /^svelte-adapter-uws(?=\/|$)/, replacement: alternate }] },
						ssr: { noExternal: ['svelte-realtime'], optimizeDeps: { exclude: ['svelte-realtime'] } }
					};
				}
				return build;
			};
			return plugins.some(p => p?.then) ? flattenPlugins(plugins).then(configure) : configure(plugins);
		},

		configureServer(server) {
			registryStarting = !!server.httpServer;
			// defineTopics lives outside the live directory. An edit to a
			// handler need not walk all of src/ while a watcher tracks it.
			watchingTopics = server.config?.server?.watch !== null;
			for (const event of ['add', 'change', 'unlink', 'unlinkDir']) {
				server.watcher.on(event, (reported) => {
					if (topics !== undefined && (event === 'unlinkDir' || /\.[jt]s$/.test(reported)) && !ownedLiveFile(reported)) topics = undefined;
				});
			}
			server.watcher.once?.('ready', () => { topics = undefined; });
			// On first transform, load the registry to populate server-side state
			let registryLoaded = false;
			/** @type {Promise<unknown> | null} */
			let startup = null;

			// Load the development tools as a Vite module from every HTML page,
			// streamed or not (works with SvelteKit and plain Vite apps).
			const base = server.config?.base || '/';
			const script = devtools ? '<script type="module" src="' + base + DEVTOOLS_PUBLIC_ID.slice(1) + '"></script>' : null;
			// Hold requests until the startup registry load has finished. The
			// realtime server module imports itself through its submodules, so
			// Vite hands a concurrent importer the partly evaluated instance: a
			// first page load racing the startup load failed with live() or
			// live.stream unavailable until a restart.
			if (script !== null || server.httpServer) {
				server.middlewares.use((_req, res, next) => {
					if (script !== null) _injectDevtools(res, script);
					if (startup === null) return next();
					startup.then(() => next(), () => next());
				});
			}

			server.httpServer?.once('listening', () => {
				if (registryLoaded) return;
				devServerId = globalThis.__uws_dev_platform?.processId;
				if (devServerId) restoreHookImports = _scopeHookReloads(server);
				registryLoaded = true;
				registryStarting = false;
				const loading = enqueueRegistry(async () => {
					if (!existsSync(liveDir)) return;
					_fileCache.clear();
					_codeCache.clear();
					_warnedExports.clear();
					if (typedImports) _writeTypeDeclarations(liveDir, dir);
					try {
						await _loadServerModule(server, REGISTRY_PUBLIC_ID);
					} catch {
						await _loadRegistryDirect(server, liveDir, dir);
					}

					// Client warmup here ends Vite's initial dependency crawl before
					// the first page contributes its imports. Let that page start the
					// crawl; configResolved already includes generated client deps.
				}).catch(reportRegistryFailure);
				// A live module whose top level never settles would hold every
				// request forever, so the hold ends after a bound with one warning.
				const held = new Promise(resolve => {
					const timer = setTimeout(() => { // determinism-allow: bounds a Vite development request hold, outside the realtime runtime
						console.warn(`[svelte-realtime] Live handlers are still loading after ${STARTUP_HOLD_MS / 1000} s; serving requests without waiting for them.\n  See: https://svti.me/vite`);
						resolve(undefined);
					}, STARTUP_HOLD_MS);
					// The hold must not keep a closing dev server's process alive.
					timer.unref?.();
					const release = () => {
						clearTimeout(timer); // determinism-allow: pairs the development request hold above
						resolve(undefined);
					};
					loading.then(release);
					server.httpServer?.once('close', release);
				});
				startup = held;
				held.then(() => { if (startup === held) startup = null; });
				return loading;
			});

			// The scan decided from the files under src/, so the server follows
			// them: when the files that configure the queue go from none to some,
			// or back, it restarts and decides again, keeping development on the
			// choice the next build will make.
			if (offline.scanned) watchOfflineSource(server);

			// Watch for new or deleted files in src/live/ - these don't trigger
			// handleHotUpdate since they're not in the module graph yet (add) or
			// have already been removed (unlink).
			for (const event of ['add', 'unlink']) {
				server.watcher.on(event, (reported) => {
					const file = ownedLiveFile(reported);
					if (!file) return;
					if (!/\.[jt]s$/.test(file) || file.endsWith('.d.ts') || _isTestFile(file) || unusedSharedFile(server, file, reported)) return;
					// Startup enumeration sees additions made before the listener runs.
					if (registryStarting) return;
					// A rejected watcher listener would end the dev server, so log
					// failures the way Vite's own add and unlink listeners do.
					return enqueueRegistry(async () => { await reloadWrite(server, file, null); }).catch((error) => {
						console.error(`[svelte-realtime] Could not reload live handlers after ${event} of ${reported}:`, error);
					});
				});
			}

			// On Vite 6+ legacy ssrLoadModule servers (Kit 2), graph-wide SSR
			// resets (such as SSR dependency optimization or tsconfig changes)
			// invalidate the SSR graph via environments.ssr.hot.send({ type:
			// 'full-reload', path: '*' }) without a `triggeredBy` file and without
			// firing handleHotUpdate or import.meta.hot on the registry module.
			// Rebind the registry only for graph-wide resets (per-file SSR HMR
			// payloads carry `triggeredBy` and are handled separately).
			const ssrHot = !_serverEnvironment(server) ? server.environments?.ssr?.hot : null;
			if (ssrHot && typeof ssrHot.send === 'function' && !_wrappedSsrHot.has(ssrHot)) {
				_wrappedSsrHot.add(ssrHot);
				const origSend = ssrHot.send.bind(ssrHot);
				/** @param {...any} args */
				ssrHot.send = (...args) => {
					const result = origSend(...args);
					const payload = args[0];
					if (payload && typeof payload === 'object' && payload.type === 'full-reload' && !payload.triggeredBy && !registryStarting && existsSync(liveDir)) {
						enqueueRegistry(async () => {
							await _hmrReloadRegistry(server, liveDir, dir, null);
						}).catch(reportRegistryFailure);
					}
					return result;
				};
			}
		},

		async closeBundle() {
			if (!devServerId || (this.environment && this.environment.name !== 'ssr')) return;
			const id = devServerId;
			devServerId = undefined;
			restoreHookImports?.();
			const { _closeDevEvaluations } = await import('../server/lifecycle.js');
			await _closeDevEvaluations(id);
		},

		async handleHotUpdate({ file: reported, server, read, modules = [] }) {
			const file = ownedLiveFile(reported);
			if (!file) return;
			// The generated $types.d.ts must never re-enter this handler: the
			// rewrite below would bump its mtime, produce the next change event
			// and loop forever, full-reloading every connected client each time.
			// Returning [] tells Vite the update is handled with no modules
			// affected, so it does not fall back to a full reload.
			if (file.endsWith('.d.ts')) return [];
			// Same non-module filter as the add/unlink watcher.
			if (!/\.[jt]s$/.test(file) || _isTestFile(file) || unusedSharedFile(server, file, reported)) return;
			if (registryStarting) return [];
			return enqueueRegistry(async () => {
				// A repeated event for an already handled write skips the server
				// reload. It runs after that reload in the queue, so its client
				// update never runs ahead of the handlers.
				const reloaded = await reloadWrite(server, file, resolve(root, reported), read);
				// A save whose reload failed updates no module: an SSR update would
				// make Vite reload the whole server graph, and the WebSocket hooks
				// would then load a new runtime without the restored handlers.
				if (reloaded === false) return [];
				if (/\.shared\.[jt]s$/.test(file)) return;

				// The legacy hook expects Vite's combined module even on Vite 6+.
				const rel = relative(liveDir, file).replace(/\\/g, '/').replace(/\.[jt]s$/, '');
				const mods = ['', ...SERVER_VARIANTS].map(variant => server.moduleGraph.getModuleById(VIRTUAL_PREFIX + rel + variant)).filter(Boolean);
				for (const mod of mods) server.moduleGraph.invalidateModule(mod);
				const client = server.environments?.client?.moduleGraph;
				if (mods.length > 0 && (!client || client.getModuleById(VIRTUAL_PREFIX + rel))) return mods;
				// A browser that never imported the stub needs no update, unless a
				// page imports the file itself: then Vite updates that module. Before
				// Vite 6 one graph serves both sides, so there any importer besides
				// the registry counts.
				const byPath = client ? client.getModulesByFile(reported)?.size
					: modules.some(node => [...node.importers].some(importer => importer.id !== REGISTRY_ID));
				return byPath ? undefined : [];
			});
		}
	};

	/**
	 * Name the live functions that a live file imports through `$live/...`.
	 * They refuse every call there, also behind a wrapper such as
	 * live.rateLimit(), so its callers would only see INTERNAL_ERROR.
	 * @param {string} importer @param {string} specifier @param {string} file
	 */
	function warnLiveImport(importer, specifier, file) {
		/** @type {string[]} */
		let imported;
		try {
			const from = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			imported = _findInCode(new RegExp(`\\b(?:import|export)\\s*(?:\\w+\\s*,\\s*)?\\{([^}]*)\\}\\s*from\\s*['"]${from}['"]`, 'g'), _readCached(importer))
				.filter(({ code }) => code).flatMap(({ text }) => text.slice(text.indexOf('{') + 1, text.indexOf('}')).split(',').map(name => name.trim().split(/\s+as\s+/)[0]));
		} catch { return; }
		const calls = _callNames(_liveSource(_readCached(file), dir + '/' + relative(liveDir, file).split(sep).join('/').replace(/\.[jt]s$/, '')).scan);
		const names = calls.filter(name => imported.includes(name));
		// Vite can resolve the same import with both slash styles on Windows.
		const key = 'live-import\0' + importer.split(sep).join('/') + '\0' + specifier + '\0' + names;
		if (names.length === 0 || _warnedExports.has(key)) return;
		_warnedExports.add(key);
		const below = relative(resolve(importer, '..'), file).split(sep).join('/');
		const path = below.startsWith('.') ? below : './' + below;
		console.warn(`[svelte-realtime] ${relative(root, importer).split(sep).join('/')} imports ${names.map(name => `'${name}'`).join(', ')} from '${specifier}'. A live function refuses every call there, also behind a wrapper such as live.rateLimit(). Import it by its path: '${path}'. The _guard of that file does not run then.\n  See: https://svti.me/ssr`);
	}

	/**
	 * Reload the server handlers for one write of a live file, unless an
	 * earlier event already handled that write. Runs inside the registry
	 * queue: an event that repeats a write whose reload failed claims the
	 * write again and retries, so a persistent failure logs once per event.
	 * @param {any} server
	 * @param {string} file - The live file, spelled under liveDir
	 * @param {string | null} reported - The path a change event named, or null for add/unlink
	 * @param {() => Promise<string>} [read] Vite's settled source reader for change events
	 * @returns {Promise<boolean | undefined>} Whether the reload registered the handlers; undefined when an earlier event handled this write
	 */
	async function reloadWrite(server, file, reported, read) {
		// Watchers can report truncation before the write has filled the file.
		// Use one settled source for the version, declarations and registry.
		let source;
		try { source = read ? await read() : await _readChangedSource(file); }
		catch (error) {
			if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
		}
		const version = claimVersion(file, source);
		if (version === null) return;
		let reloaded = false;
		try {
			if (reported === null) {
				_fileCache.clear();
				_codeCache.clear();
				_warnedExports.clear();
			} else {
				_fileCache.delete(file);
				_codeCache.delete('client:' + file);
				for (const variant of ['', ...SERVER_VARIANTS]) _codeCache.delete('ssr:' + variant.slice(1) + ':' + file);
			}
			if (source !== undefined) _fileCache.set(file, source);

			// Regenerate type declarations on file change
			if (typedImports) _writeTypeDeclarations(liveDir, dir);

			// Server-side HMR: invalidate the changed module so Vite re-executes
			// it, under each spelling it may have been imported with. An add can
			// name a file the graph still holds: an editor that saves by
			// replacing the file reports unlink and add instead of a change.
			const graph = _serverModuleGraph(server);
			for (const spelling of new Set(reported === null ? [file] : [file, reported])) {
				const ssrMods = graph.getModulesByFile(spelling.split(sep).join('/'));
				if (ssrMods) {
					for (const m of ssrMods) graph.invalidateModule(m);
				}
			}

			// Re-register all server handlers
			const rel = relative(liveDir, file).replace(/\\/g, '/').replace(/\.[jt]s$/, '');
			reloaded = await _hmrReloadRegistry(server, liveDir, dir, rel, file);
		} finally {
			if (!reloaded) releaseVersion(file, version);
		}
		return reloaded;
	}
}
