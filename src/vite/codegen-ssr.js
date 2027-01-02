// @ts-check
import { readFileSync } from 'node:fs';
import { sep, posix } from 'node:path';
import { SERVER_CALLS_PUBLIC_ID } from './constants.js';
import { _readCached } from './source-cache.js';
import { _NOOP_RPC } from './codegen-client.js';
import { _isDynamicExport } from './extract-types.js';
import { _moduleExports, _extractAggregateWindows, _extractRoomInfo, _extractMultiplayerInfo, _liveSource } from './extract-options.js';
import { LIVE_EXPORT_RE, VALIDATED_EXPORT_RE, STREAM_EXPORT_RE, DYNAMIC_STREAM_RE, CRON_EXPORT_RE, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE, DERIVED_EXPORT_RE, DYNAMIC_DERIVED_RE, ROOM_EXPORT_RE, MULTIPLAYER_EXPORT_RE, SMOOTH_EXPORT_RE, DOC_EXPORT_RE, WEBHOOK_EXPORT_RE, WEBHOOK_INBOUND_EXPORT_RE, WEBHOOK_OUTBOUND_EXPORT_RE, CHANNEL_EXPORT_RE, DYNAMIC_CHANNEL_RE, RATE_LIMIT_EXPORT_RE, EFFECT_EXPORT_RE, AGGREGATE_EXPORT_RE, FLAG_EXPORT_RE, LOCK_EXPORT_RE, PUBLIC_EXPORT_RE, PUBLIC_COMMENT_RE, IDEMPOTENT_EXPORT_RE, VOLATILE_EXPORT_RE, RPC_EXPORT_PATTERNS } from './patterns.js';

/**
 * Stand-ins for the exports that are callable stubs in the browser (see
 * codegen-server-calls.js). A named export wins over the star export. Under
 * Vitest each one can look at the export itself, which a test may have mocked.
 * @param {string[]} names
 * @param {(name: string) => string} pathOf
 * @param {string} from
 * @param {string} file - as a string literal
 */
function _refusedCalls(names, pathOf, from, file) {
	if (names.length === 0) return '';
	const refused = (/** @type {string} */ name) => `$refuse(${pathOf(name)}, ${JSON.stringify(from)})`;
	const testing = from === 'test';
	return [
		`import { refuse as $refuse${testing ? ', mockOr as $mockOr' : ''} } from ${JSON.stringify(SERVER_CALLS_PUBLIC_ID)};`,
		...(testing ? [`import * as $file from ${file};`] : []),
		...names.map(name => `const ${name}$ = ${testing ? `$mockOr(() => $file.${name}, ${refused(name)})` : refused(name)}; export { ${name}$ as ${name} };`)
	].join('\n') + '\n';
}

/**
 * The exports of a live file that are callable stubs in the browser.
 * @param {string} scan - from _liveSource
 */
export function _callNames(scan) {
	const names = (/** @type {RegExp[]} */ patterns) => patterns.flatMap(re => [...scan.matchAll(re)].map(match => match[1]));
	const streams = new Set(names([STREAM_EXPORT_RE, CHANNEL_EXPORT_RE, DERIVED_EXPORT_RE, FLAG_EXPORT_RE, AGGREGATE_EXPORT_RE]));
	return [...new Set(names([...RPC_EXPORT_PATTERNS, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE]))].filter(name => !streams.has(name));
}

/**
 * The names that a module passes on with `export *`. A module that cannot be
 * found or read adds none.
 * @param {string[]} stars - what it exports that way
 * @param {string} importer
 * @param {(from: string, importer: string) => Promise<string | null>} resolve
 * @param {Set<string>} [seen] - modules already read, so a cycle ends
 * @returns {Promise<string[]>}
 */
export async function _starExportNames(stars, importer, resolve, seen = new Set([importer])) {
	/** @type {string[]} */
	const found = [];
	for (const star of stars) {
		try {
			const path = await resolve(star, importer);
			if (!path || seen.has(path) || !/\.[cm]?[jt]sx?$/.test(path)) continue;
			seen.add(path);
			const exported = _moduleExports(readFileSync(path, 'utf8'));
			found.push(...exported.names, ...await _starExportNames(exported.stars, path, resolve, seen));
		} catch { /* the import itself reports it */ }
	}
	return found;
}

/**
 * Generate SSR stubs for a live module.
 * Re-exports everything from the real module, adds .load() wrappers for streams
 * and refuses calls of live functions.
 * @param {string} filePath
 * @param {string} modulePath
 * @param {string} [dir] - the live directory, for messages
 * @param {string} [from] - who imports the module: 'component', 'server', 'live' for another live file, 'test' under Vitest or '' when unknown
 * @param {string[] | null} [names] - every name the file exports, for vite dev and Vitest, or null when Rollup builds
 * @returns {string}
 */
export function _generateSsrStubs(filePath, modulePath, dir = 'src/live', from = '', names = []) {
	const normalized = filePath.split(sep).join(posix.sep);
	// Declarations are found in `scan` and read from `source` (see _liveSource).
	const { scan, text: source } = _liveSource(_readCached(filePath), `${dir}/${modulePath}`);

	/** @type {string[]} */
	const storeNames = [];
	/** @type {Set<string>} */
	const dynamicNames = new Set();
	/** @type {Array<{ name: string, info: ReturnType<typeof _extractRoomInfo> }>} */
	const rooms = [];
	/** @type {Array<{ name: string, windows: string[] }>} */
	const windowedAggregates = [];
	let match;

	// Collect stream-like exports and classify each as dynamic-factory or
	// static-readable. This MUST agree with the client-side stub generation
	// (which uses `_isDynamicExport` for the same decision) - otherwise the
	// SSR stub emits a factory while the client stub emits a readable, the
	// page is compiled against the static client shape, and `$storeName`
	// during SSR calls `factory.subscribe(...)` which crashes with
	// "store.subscribe is not a function". One classifier, both call sites.
	// Aggregates with `windows: { ... }` are split out into a separate set --
	// they need a namespace stub (one readable per window), not the
	// single-readable shape that single-state aggregates take.
	const _streamApiByRe = [
		[STREAM_EXPORT_RE, 'live\\.stream'],
		[CHANNEL_EXPORT_RE, 'live\\.channel'],
		[DERIVED_EXPORT_RE, 'live\\.derived']
	];
	for (const [re, apiName] of _streamApiByRe) {
		re.lastIndex = 0;
		while ((match = re.exec(scan)) !== null) {
			const name = match[1];
			storeNames.push(name);
			if (_isDynamicExport(source, name, apiName)) dynamicNames.add(name);
		}
	}
	// live.flag() exports take the static-readable shape unconditionally --
	// the client stub emits them as plain set-merge readables (never
	// factory-shaped), and the registry registers the same `module/name`
	// direct-call path streams use, so `.load()` hydration works as-is.
	FLAG_EXPORT_RE.lastIndex = 0;
	while ((match = FLAG_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		storeNames.push(name);
	}
	AGGREGATE_EXPORT_RE.lastIndex = 0;
	while ((match = AGGREGATE_EXPORT_RE.exec(scan)) !== null) {
		const aggName = match[1];
		const windowKeys = _extractAggregateWindows(source, aggName);
		if (windowKeys && windowKeys.length > 0) {
			windowedAggregates.push({ name: aggName, windows: windowKeys });
		} else {
			storeNames.push(aggName);
		}
	}

	// Collect live.room() exports - the SSR stub exposes a namespace object
	// whose data/presence/cursors are always-undefined readables (factory-shaped
	// when the topic is dynamic) and whose actions are no-op stubs returning
	// undefined. Without these, SSR rendering of pages that call `board.data(id)`
	// crashes because the source module's `board` export is the server-side
	// roomExport (with __dataStream / __presenceStream) and lacks `data`.
	ROOM_EXPORT_RE.lastIndex = 0;
	while ((match = ROOM_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		rooms.push({ name, info: _extractRoomInfo(source, name) });
	}

	// Collect live.multiplayer() exports - the SSR stub mirrors the room
	// namespace (factory-shaped sub-streams, no-op actions) plus the empty
	// collaborative views and no-op cursor methods, so a page that renders
	// `board.status` / `board.move(...)` during SSR does not crash.
	/** @type {Array<{ name: string, info: ReturnType<typeof _extractMultiplayerInfo> }>} */
	const multiplayers = [];
	MULTIPLAYER_EXPORT_RE.lastIndex = 0;
	while ((match = MULTIPLAYER_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		multiplayers.push({ name, info: _extractMultiplayerInfo(source, name) });
	}

	// Collect live.smooth() exports - the SSR stub renders an inert predicted
	// view (the runtime options arrive at the factory call, so `local` echoes
	// the caller's own initial state) and no-op send methods, so a page that
	// constructs the view during SSR does not crash before hydration.
	/** @type {string[]} */
	const smooths = [];
	SMOOTH_EXPORT_RE.lastIndex = 0;
	while ((match = SMOOTH_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		smooths.push(name);
	}

	// Collect CRDT document exports - the SSR stub renders an inert empty
	// replica view (empty containers, no-op writes), so a page that
	// constructs the store during SSR does not crash before hydration.
	/** @type {Array<{ name: string, kind: string }>} */
	const docs = [];
	DOC_EXPORT_RE.lastIndex = 0;
	while ((match = DOC_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		docs.push({ name, kind: match[2] });
	}

	// Escape paths for safe embedding in generated code
	const safePath = JSON.stringify(normalized);
	const safeModulePath = (name) => JSON.stringify(modulePath + '/' + name);

	const calls = _callNames(scan);
	const generated = [...storeNames, ...[...windowedAggregates, ...rooms, ...multiplayers, ...docs].map(({ name }) => name), ...smooths];
	// A file that the live file imports can import it back, and then this module
	// runs before the live file has finished. vite dev copies the names of a star
	// export once, so a constant that is not there yet would stay undefined. A
	// named export reads the value when it is used. A build links the names, but
	// for `import * as` Rollup before 4.68.1 reads all of them at once as well. It
	// writes getters for a module that uses such an object of itself, and it never
	// leaves out what a try block uses.
	const own = [...new Set(names)].filter(name => !generated.includes(name) && !calls.includes(name));
	const code = `export * from ${safePath};\n`
		+ (own.length > 0 ? `export { ${own.join(', ')} } from ${safePath};\n` : '')
		+ (names ? '' : `import * as $all from ${JSON.stringify('$live/' + modulePath + (from && '?' + from))}; try { $all; } catch {}\n`)
		+ _refusedCalls(calls, safeModulePath, from, safePath);
	if (generated.length === 0) return code;
	// Only the calls depend on the importer. What is generated comes from one
	// module, so a stream is the same object in a route, a component and a helper.
	if (from !== '' && from !== 'test') return code + `export { ${generated.join(', ')} } from ${JSON.stringify('$live/' + modulePath)};\n`;

	// Wrap store-like exports in readable() for SSR $ prefix support
	const lines = [
		`import { readable as svelteReadable } from 'svelte/store';`,
		`const ssrSnapshot = Symbol.for('svelte-realtime.ssr-snapshot');`,
		`const snapshot = (value) => Object.defineProperties(svelteReadable(value), { current: { enumerable: true, configurable: true, get: () => value }, [ssrSnapshot]: { value: true } });`,
		// Every client method a component script can reach exists and does
		// nothing. Optimistic calls never run their operation on the server.
		`const history = { enableHistory() {}, pauseHistory() {}, resumeHistory() {}, undo() {}, redo() {}, canUndo: false, canRedo: false };`,
		`const controls = { attach: async () => {}, detach() {}, optimistic: () => () => {}, mutate: async () => {}, createOptimistic: async () => {}, loadMore: async () => false, hasMore: false, cursor: null };`,
		// Reading a stream opens the connection in the browser. The adapter asks to
		// be told while the page renders, so that its HTML can open it already.
		`const opens = () => globalThis[Symbol.for('svelte-adapter-uws.early')]?.();`,
		`const live = (store, value) => { const { subscribe } = store; store.subscribe = (...args) => { opens(); return subscribe(...args); }; return Object.defineProperty(store, 'current', { enumerable: true, get: () => { opens(); return value; } }); };`,
		`const readable = (value, open = false) => { const store = Object.assign(snapshot(value), history, controls, { error: snapshot(null), status: snapshot('loading'), phase: snapshot('initialized'), rune() { return this; }, map(fn) { return readable(Array.isArray(value) ? value.map(fn) : [], open); }, when(condition) { return readable(condition === true ? value : undefined, open && condition === true); } }); return open ? live(store, value) : store; };`,
		// Only generated streams carry a path. Derived views and status
		// readables cannot be passed to subscribeAt.
		`const stream = (path, value) => Object.assign(readable(value, true), { __streamPath: path, pending: readable(false), hydrate: data => stream(path, data) });`,
		`const factory = path => Object.assign(() => stream(path), { __streamPath: path, [ssrSnapshot]: true });`,
		`import { __directCall } from 'svelte-realtime/server';`
	];

	for (const name of storeNames) {
		const helper = dynamicNames.has(name) ? 'factory' : 'stream';
		lines.push(`const _${name} = ${helper}(${safeModulePath(name)});`);
		lines.push(`_${name}.load = (platform, options) => __directCall(${safeModulePath(name)}, options?.args || [], platform, options);`);
		lines.push(`export { _${name} as ${name} };`);
	}

	for (const { name, windows } of windowedAggregates) {
		// Windowed aggregate namespace: each window is a static readable
		// (the per-window output topic delivers one publish per window per
		// event/boundary/slide, so factory-shaped is not needed). The
		// `.load(platform)` direct-call path resolves to the per-window
		// path so SSR can hydrate a specific window's initial state.
		const memberDecls = [];
		for (const wn of windows) {
			const path = safeModulePath(name + '/__window/' + wn);
			memberDecls.push(`const _${name}_${wn} = stream(${path});`);
			memberDecls.push(`_${name}_${wn}.load = (platform, options) => __directCall(${path}, options?.args || [], platform, options);`);
		}
		lines.push(...memberDecls);
		const ns = windows.map(wn => `${JSON.stringify(wn)}: _${name}_${wn}`).join(', ');
		lines.push(`const _${name} = { ${ns} };`);
		lines.push(`export { _${name} as ${name} };`);
	}

	for (const { name, info } of rooms) {
		// Room namespace: always factory-shaped sub-streams (rooms are
		// per-instance dynamic by design; the topic function takes the
		// boardId-equivalent argument). Actions are no-op promise-returning
		// stubs that resolve with undefined; they are never called during
		// SSR (action handlers fire post-hydration on user interaction).
		lines.push(`const _${name}_data = factory(${safeModulePath(name + '/__data')});`);
		lines.push(`_${name}_data.load = (platform, options) => __directCall(${safeModulePath(name + '/__data')}, options?.args || [], platform, options);`);
		const subFactories = [`data: _${name}_data`];
		if (info.hasPresence) {
			lines.push(`const _${name}_presence = factory(${safeModulePath(name + '/__presence')});`);
			subFactories.push(`presence: _${name}_presence`);
		}
		if (info.hasCursors) {
			lines.push(`const _${name}_cursors = factory(${safeModulePath(name + '/__cursors')});`);
			subFactories.push(`cursors: _${name}_cursors`);
		}
		if (info.hasOwner) {
			lines.push(`const _${name}_owner = factory(${safeModulePath(name + '/__owner')});`);
			subFactories.push(`owner: _${name}_owner`);
		}
		// The lobby-browser view renders empty during SSR (no live subscription);
		// the client RoomsList takes over on hydration.
		if (info.isEnumerable) {
			subFactories.push(`rooms: () => ({ rooms: new Map(), status: 'idle', list: () => Promise.resolve([]), destroy: () => {} })`);
		}
		for (const action of info.actions) {
			subFactories.push(`${action}: () => Promise.resolve(undefined)`);
		}
		lines.push(`const _${name} = { ${subFactories.join(', ')} };`);
		lines.push(`export { _${name} as ${name} };`);
	}

	if (multiplayers.some(({ info }) => !info.canSendCursors)) lines.push(_NOOP_RPC);
	for (const { name, info } of multiplayers) {
		// Multiplayer namespace: the same factory-shaped sub-streams a room
		// uses, plus an empty connection-status readable and no-op cursor
		// methods. The client factory replaces all of this on hydration.
		lines.push(`const _${name}_data = factory(${safeModulePath(name + '/__data')});`);
		lines.push(`_${name}_data.load = (platform, options) => __directCall(${safeModulePath(name + '/__data')}, options?.args || [], platform, options);`);
		const mpFactories = [`data: _${name}_data`];
		if (info.hasPresence) {
			lines.push(`const _${name}_presence = factory(${safeModulePath(name + '/__presence')});`);
			mpFactories.push(`presence: _${name}_presence`);
		}
		if (info.hasCursors) {
			lines.push(`const _${name}_cursors = factory(${safeModulePath(name + '/__cursors')});`);
			mpFactories.push(`cursors: _${name}_cursors`);
		}
		if (info.hasOwner) {
			lines.push(`const _${name}_owner = factory(${safeModulePath(name + '/__owner')});`);
			mpFactories.push(`owner: _${name}_owner`);
		}
		mpFactories.push(`status: readable('connecting')`);
		const cursor = info.canSendCursors ? '() => {}' : '$noopRpc()';
		mpFactories.push(`move: ${cursor}`, `reportViewport: ${cursor}`);
		// Field-surface members rendered as their empty server-side state before
		// hydration (live values arrive on the client once the room subscribes).
		mpFactories.push(`typing: []`);
		mpFactories.push(`locks: {}`);
		mpFactories.push(`selections: {}`);
		mpFactories.push(info.reactions ? `reactions: factory(${safeModulePath(name + '/__reactions')})` : `reactions: []`);
		mpFactories.push(`setTyping: () => {}`);
		mpFactories.push(`acquireLock: () => {}`);
		mpFactories.push(`releaseLock: () => {}`);
		mpFactories.push(`setSelection: () => {}`);
		mpFactories.push(`react: () => {}`);
		// identify(...) and room(...) render their empty collaborative state on
		// the server so a page that names self or reads the aggregated roster
		// during SSR does not crash before hydration. No rune import on the
		// server: room() returns a plain object, not a MultiplayerRoom. The gate
		// mirrors the client room-view gate exactly (presence, cursors, OR any
		// field surface) so a field-only export renders room() on both sides and
		// never throws board.room-is-not-a-function during SSR.
		const ssrHasField = info.typing || info.hasLocks || info.selections || info.reactions;
		if (info.hasPresence || info.hasCursors || ssrHasField || info.hasOwner) {
			mpFactories.push(`identify: () => {}`);
			// The view is named so bindDoc can return it - the client
			// MultiplayerRoom.bindDoc(doc) returns `this` for chaining, and a
			// page calling room(id).bindDoc(doc) at component top level must
			// get the same shape back during SSR; here() returns it too, since
			// its send methods are the view's no-ops. watch() renders the same
			// empty state: joining only ever happens on the client.
			lines.push(`const _${name}_view = () => { const _v = { others: [], cursors: [], me: null, status: 'connecting', typing: [], locks: {}, selections: {}, reactions: [], owner: null, isOwner: false, move: () => {}, reportViewport: () => {}, setTyping: () => {}, acquireLock: () => {}, releaseLock: () => {}, setSelection: () => {}, react: () => {}, here: () => _v, bindDoc: () => _v, destroy: () => {} }; return _v; };`);
			mpFactories.push(`room: _${name}_view`);
			mpFactories.push(`watch: _${name}_view`);
		}
		for (const action of info.actions) {
			mpFactories.push(`${action}: () => Promise.resolve(undefined)`);
		}
		lines.push(`const _${name} = { ${mpFactories.join(', ')} };`);
		lines.push(`export { _${name} as ${name} };`);
	}

	for (const name of smooths) {
		// Smooth namespace: no-op send paths and a factory returning the
		// view's empty server-side shape. `local` echoes the caller's own
		// initial (the trailing factory argument carries it at runtime), so
		// SSR markup renders the entity at its starting state and the client
		// factory replaces everything on hydration.
		lines.push(`const _${name} = { _command: () => Promise.resolve(undefined), _sync: () => Promise.resolve(undefined), status: readable('connecting'), smooth: (...args) => { const o = args.length > 0 ? args[args.length - 1] : undefined; return { local: o && typeof o === 'object' ? o.initial : undefined, remote: new Map(), status: 'connecting', overflowed: false, stalled: false, self: null, freshness: () => undefined, sample: () => ({ local: { state: null, x: NaN, y: NaN, positional: false }, changed: false, remoteCount: 0, renderTime: 0 }), forEachRemote: () => {}, command: () => 0, sendAction: () => {}, shoot: () => {}, reportCenter: () => {}, clearCenter: () => {}, now: () => 0, resync: () => {}, onEvent: () => () => {}, destroy: () => {} }; } };`);
		lines.push(`export { _${name} as ${name} };`);
	}

	if (docs.length > 0) {
		// Inert empty replica views for SSR: empty containers, no-op writes,
		// shared lifecycle fields. The client factory replaces everything on
		// hydration; markup renders the document at its empty starting state.
		lines.push(`const __ssrDocBase = () => ({ readOnly: false, synced: false, degraded: false, access: null, lastRefusal: null, status: 'connecting', resync: () => {}, destroy: () => {} });`);
		lines.push(`const __ssrDocMap = () => ({ ...__ssrDocBase(), get: () => undefined, has: () => false, size: 0, keys: () => [][Symbol.iterator](), values: () => [][Symbol.iterator](), entries: () => [][Symbol.iterator](), toJSON: () => ({}), set: () => {}, delete: () => {}, clear: () => {} });`);
		lines.push(`const __ssrDocArray = () => ({ ...__ssrDocBase(), at: () => undefined, length: 0, toArray: () => [], toJSON: () => [], push: () => {}, insert: () => {}, delete: () => {} });`);
		lines.push(`const __ssrDocText = () => ({ ...__ssrDocBase(), toString: () => '', value: '', length: 0, insert: () => {}, delete: () => {}, anchorRange: () => new Uint8Array(), resolveRange: () => null });`);
		lines.push(`const __ssrDocHandle = () => ({ ...__ssrDocBase(), map: () => __ssrDocMap(), array: () => __ssrDocArray(), text: () => __ssrDocText(), transact: () => {} });`);
	}
	for (const { name, kind } of docs) {
		const factory = kind === 'doc' ? '__ssrDocHandle' : kind === 'map' ? '__ssrDocMap' : '__ssrDocArray';
		lines.push(`const _${name} = { _sync: () => Promise.resolve(undefined), _update: () => {}, _close: () => {}, status: readable('connecting'), ${kind}: () => ${factory}() };`);
		lines.push(`export { _${name} as ${name} };`);
	}

	return code + lines.join('\n') + '\n';
}
