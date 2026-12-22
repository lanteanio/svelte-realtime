// @ts-check
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { _readCached } from './source-cache.js';
import { _findLiveFiles } from './codegen-registry.js';
import { _warnUnsafeExports } from './scanner.js';
import { _extractErrorCodes, _isDynamicExport } from './extract-types.js';
import { _extractAggregateWindows, _extractRoomInfo, _extractMultiplayerInfo, _liveSource } from './extract-options.js';
import { RPC_EXPORT_PATTERNS, STREAM_EXPORT_RE, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE, DERIVED_EXPORT_RE, ROOM_EXPORT_RE, MULTIPLAYER_EXPORT_RE, SMOOTH_EXPORT_RE, DOC_EXPORT_RE, CHANNEL_EXPORT_RE, AGGREGATE_EXPORT_RE, FLAG_EXPORT_RE } from './patterns.js';

// The `.load()` SSR-degradation options, shared across every generated stream
// kind so the documented `fallback` / `onError` stay typed in one place
// (mirrors the internal `__directCall` options type in server.d.ts).
/** @param {string} [args] */
function loadOptions(args = 'any[]') {
	return `{ args?: ${args}; user?: import('svelte-realtime/server').RegisteredUser; fallback?: any; onError?: (err: any) => void | Promise<void> }`;
}
const LOAD_OPTS = loadOptions();
const RPC_STUB = "ReturnType<typeof import('svelte-realtime/client').__rpc>";

/**
 * Use the same member selection as the client stubs. Type queries preserve
 * module-local payload types without loading server code in the browser.
 * @param {string} name
 * @param {string | null} module
 * @param {ReturnType<typeof _extractRoomInfo> | ReturnType<typeof _extractMultiplayerInfo>} info
 * @param {boolean} isMultiplayer
 */
function roomDeclaration(name, module, info, isMultiplayer) {
	const room = module && `typeof import(${JSON.stringify(module)}).${name}`;
	const args = room ? `import('svelte-realtime/server').RoomClientArgs<${room}>` : 'any[]';
	const dataArgs = room ? `import('svelte-realtime/server').RoomClientArgs<${room}, true>` : 'any[]';
	const stream = `(...args: ${args}) => $Client.StreamStore<any>`;
	const rpc = RPC_STUB;
	const members = [`data: (...args: ${dataArgs}) => $Client.StreamStore<any>`];
	if (info.hasPresence) members.push(`presence: ${stream}`);
	if (info.hasCursors) members.push(`cursors: ${stream}`);
	if (info.hasOwner) members.push(`owner: ${stream}`);
	if (!isMultiplayer && info.isEnumerable) members.push("rooms: () => import('svelte-realtime/rooms').RoomsList");
	if (isMultiplayer) {
		const mp = /** @type {ReturnType<typeof _extractMultiplayerInfo>} */ (info);
		const fields = mp.typing || mp.hasLocks || mp.selections;
		const cursor = mp.canSendCursors ? rpc : '$Client.RpcClientHandle<any[], void>';
		members.push("status: import('svelte-realtime/client').CurrentReadable<string>", `move: ${cursor}`, `reportViewport: ${cursor}`);
		if (fields) members.push(`_setField: ${rpc}`);
		if (mp.reactions) members.push(`reactions: ${stream}`, `_emitReaction: ${rpc}`);
		else members.push('reactions: any[]');
		// __mpFields supplies empty views and no-op methods even without a roster.
		members.push('typing: any[]', 'locks: Record<string, any>', 'selections: Record<string, any>');
		for (const method of ['setTyping', 'acquireLock', 'releaseLock', 'setSelection', 'react']) {
			members.push(`${method}: (...args: any[]) => void`);
		}
		if (mp.hasPresence || mp.hasCursors || fields || mp.reactions || mp.hasOwner) {
			members.push("identify: (key: import('svelte-realtime/multiplayer').LocalKey) => void",
				"room: (...args: any[]) => import('svelte-realtime/multiplayer').MultiplayerRoom",
				"watch: (...args: any[]) => import('svelte-realtime/multiplayer').MultiplayerView");
		}
	}
	for (const action of info.actions) {
		const signature = room
			? `$Client.RpcClient<import('svelte-realtime/server').RoomClientAction<${room}, ${JSON.stringify(action)}>>`
			: rpc;
		members.push(`${action}: ${signature}`);
	}
	return `  export const ${name}: {\n    ${members.join(';\n    ')};\n  };`;
}

/**
 * Generate and write type declarations for all $live/ modules.
 * Creates `$types.d.ts` in the live directory with ambient module declarations.
 * @param {string} liveDir
 * @param {string} dir
 * @param {(path: string) => string} [readSource]
 */
export function _writeTypeDeclarations(liveDir, dir, readSource = _readCached) {
	const typesPath = resolve(liveDir, '$types.d.ts');
	const content = _generateTypeDeclarations(liveDir, dir, readSource);
	if (content) {
		// Skip identical rewrites: an mtime bump re-enters file watchers, and
		// with a second Vite instance on the same checkout it would ping-pong
		// regeneration between the two processes indefinitely.
		let existing = null;
		try { existing = readFileSync(typesPath, 'utf-8'); } catch {}
		if (existing !== content) {
			writeFileSync(typesPath, content);
		}
	} else if (existsSync(typesPath)) {
		// Remove stale declarations when all live modules are deleted
		rmSync(typesPath, { force: true });
	}
}

/**
 * Generate ambient module declarations for all $live/ modules.
 * Type queries let TypeScript resolve local aliases, inference, and JSDoc.
 * @param {string} liveDir
 * @param {string} dir
 * @param {(path: string) => string} [readSource]
 * @returns {string}
 */
export function _generateTypeDeclarations(liveDir, dir, readSource = _readCached) {
	if (!existsSync(liveDir)) return '';

	const files = _findLiveFiles(liveDir);
	if (files.length === 0) return '';

	const declarations = [
		'// Auto-generated by svelte-realtime - do not edit',
		'// Provides client-side types for $live/ imports',
		''
	];

	for (const filePath of files) {
		const rel = relative(liveDir, filePath).replace(/\\/g, '/').replace(/\.[jt]s$/, '');
		// Declarations are found in `scan` and read from `source` (see _liveSource).
		const { scan, text: source } = _liveSource(readSource(filePath), `${dir}/${rel}`);
		const isTS = filePath.endsWith('.ts');

		/** @type {string[]} */
		const exports = [];
		/** @type {Set<string>} */
		const handledNames = new Set();
		let needsModule = false;

		// The server wrapper already carries the handler signature (including
		// schema input types). Don't reparse annotations outside their scope.
		let match;
		for (const pattern of [...RPC_EXPORT_PATTERNS, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE]) {
			pattern.lastIndex = 0;
			while ((match = pattern.exec(scan)) !== null) {
				const name = match[1];
				if (handledNames.has(name)) continue;
				handledNames.add(name);
				needsModule = true;
				const fn = `__Live[${JSON.stringify(name)}]`;
				const binary = pattern === BINARY_EXPORT_RE;
				const upload = pattern === UPLOAD_EXPORT_RE;
				const prefix = binary ? 'buffer: ArrayBuffer | ArrayBufferView, ' :
					upload ? 'source: Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>, ' : '';
				const params = `$Server.RpcClientArgs<${fn}${binary ? ', true' : ''}>`;
				const args = `${prefix}...args: ${isTS ? params : `$Server.JsClientArgs<${params}>`}`;
				const result = `${upload ? '$Client.UploadHandle' : 'Promise'}<$Server.LiveResult<${fn}${isTS ? '' : ', true'}>>`;
				if (binary || upload) {
					exports.push(`  export const ${name}: (${args}) => ${result};`);
				} else {
					const overloads = `$Server.RpcOverloads<${fn}${isTS ? '' : ', true'}> & `;
					exports.push(`  export const ${name}: $Client.RpcClient<${overloads}((${args}) => ${result})>;`);
				}
			}
		}

		// Extract thrown LiveError codes for typed error unions
		const errorCodes = _extractErrorCodes(source);
		if (errorCodes.length > 0) {
			// JSON.stringify, not a raw `'${c}'`: the extractor happens to restrict
			// codes to \w+ today, so a raw interpolation is safe only by accident.
			// Quoting here keeps the invariant (every generated string literal is
			// escaped) true on its own terms if that pattern ever widens.
			const union = errorCodes.map(c => JSON.stringify(c)).join(' | ');
			exports.push(`  export type ErrorCode = ${union};`);
		}

		// Match the runtime stub's factory/store choice. The topic (or derived
		// source factory) can take arguments that its loader ignores.
		for (const [pattern, api] of /** @type {const} */ ([
			[STREAM_EXPORT_RE, 'live\\.stream'], [CHANNEL_EXPORT_RE, 'live\\.channel'], [DERIVED_EXPORT_RE, 'live\\.derived']
		])) {
			pattern.lastIndex = 0;
			while ((match = pattern.exec(scan)) !== null) {
				const name = match[1];
				if (handledNames.has(name)) continue;
				handledNames.add(name);
				needsModule = true;
				const fn = `__Live[${JSON.stringify(name)}]`;
				const jsFlag = isTS ? '' : ', true';
				const value = `$Server.StreamValue<${fn}${jsFlag}>`;
				const store = `$Client.StreamStore<${value} | undefined>`;
				const dynamic = _isDynamicExport(source, name, api);
				const params = `$Server.StreamClientArgs<${fn}>`;
				const args = isTS ? params : `$Server.JsClientArgs<${params}>`;
				const client = dynamic ? `((...args: ${args}) => ${store})` : store;
				exports.push(`  export const ${name}: ${client} & { load<Args extends any[] | []>(platform: any, options?: ${loadOptions(`$Server.StreamLoadArgs<Args, ${args}>`)}): Promise<$Server.StreamLoadResult<${fn}${jsFlag}>> };`);
			}
		}

		// Detect live.aggregate() exports (read-only stream)
		AGGREGATE_EXPORT_RE.lastIndex = 0;
		while ((match = AGGREGATE_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				const windowKeys = _extractAggregateWindows(source, name);
				if (windowKeys && windowKeys.length > 0) {
					// Windowed: emit a namespace shape with one StreamStore
					// per window. Each window has its own .load(platform).
					const memberLines = windowKeys.map(wn =>
						`    ${JSON.stringify(wn)}: $Client.StreamStore<any> & { load(platform: any, options?: ${LOAD_OPTS}): Promise<any> };`
					).join('\n');
					exports.push(`  export const ${name}: {\n${memberLines}\n  };`);
				} else {
					exports.push(`  export const ${name}: $Client.StreamStore<any> & { load(platform: any, options?: ${LOAD_OPTS}): Promise<any> };`);
				}
			}
		}

		// Detect live.flag() exports (readable set-merge stream)
		FLAG_EXPORT_RE.lastIndex = 0;
		while ((match = FLAG_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				exports.push(`  export const ${name}: $Client.StreamStore<any> & { load(platform: any, options?: ${LOAD_OPTS}): Promise<any> };`);
			}
		}

		// Detect live.smooth() exports - the namespace carries the send paths
		// and the smooth(...) factory returning the predicted view.
		SMOOTH_EXPORT_RE.lastIndex = 0;
		while ((match = SMOOTH_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				exports.push(`  export const ${name}: { _command: ${RPC_STUB}, _sync: ${RPC_STUB}, _center: ${RPC_STUB}, _action: ${RPC_STUB}, _shoot: ${RPC_STUB}, _leave: ${RPC_STUB}, status: import('svelte-realtime/client').CurrentReadable<string>, smooth: import('svelte-realtime/smooth').SmoothFactory };`);
			}
		}

		// Detect CRDT document exports - the namespace carries the send paths
		// and a factory (named after the kind) returning the replica view.
		DOC_EXPORT_RE.lastIndex = 0;
		while ((match = DOC_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			const kind = match[2];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				const viewType = kind === 'doc' ? 'DocHandle' : kind === 'map' ? 'DocMap' : 'DocList';
				exports.push(`  export const ${name}: { _sync: ${RPC_STUB}, _update: ${RPC_STUB}, _close: ${RPC_STUB}, status: import('svelte-realtime/client').CurrentReadable<string>, ${kind}: (...args: any[]) => import('svelte-realtime/doc').${viewType} };`);
			}
		}

		// Multiplayer and plain room namespaces share streams and scoped actions.
		for (const [pattern, extract, isMultiplayer] of /** @type {const} */ ([[MULTIPLAYER_EXPORT_RE, _extractMultiplayerInfo, true], [ROOM_EXPORT_RE, _extractRoomInfo, false]])) {
			pattern.lastIndex = 0;
			while ((match = pattern.exec(scan)) !== null) {
				const name = match[1];
				if (handledNames.has(name)) continue;
				handledNames.add(name);
				exports.push(roomDeclaration(name, isTS ? './' + rel + '.js' : null, extract(source, name), isMultiplayer));
			}
		}

		// Warn about exports with non-path-safe names (after all valid names collected)
		_warnUnsafeExports(scan, `${dir}/${rel}`, handledNames);

		if (exports.length > 0) {
			// JSON.stringify the module name like every other codegen
			// interpolation: a crafted filename must not break out of
			// the module-name string and inject declaration text.
			declarations.push(`declare module ${JSON.stringify('$live/' + rel)} {`);
			// A $-prefixed type namespace cannot collide with a handler name.
			declarations.push("  import type * as $Client from 'svelte-realtime/client';");
			if (needsModule) {
				declarations.push("  import type * as $Server from 'svelte-realtime/server';");
				// Ambient modules otherwise export even non-exported type aliases.
				declarations.push('  export {};');
				// Without allowJs (or a sibling declaration), TS7016 applies to
				// the JS module query alone. Keep checking every client export.
				if (!isTS) declarations.push('  // @ts-ignore - JavaScript can lack declarations when allowJs is disabled.');
				declarations.push(`  type __Live = typeof import(${JSON.stringify('./' + rel + '.js')});`);
			}
			declarations.push('');
			const includePlaceholder = !handledNames.has('empty');
			declarations.push(...exports);
			if (includePlaceholder) declarations.push(`  export const empty: $Client.CurrentReadable<undefined>;`);
			declarations.push('}');
			declarations.push('');
		}
	}

	return declarations.join('\n');
}
