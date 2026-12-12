// @ts-check
import { existsSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { resolve, relative } from 'path';
import { _readCached } from './source-cache.js';
import { _findLiveFiles } from './codegen-registry.js';
import { _warnUnsafeExports } from './scanner.js';
import { _extractFunctionSignature, _extractFunctionSignatureFor, _extractErrorCodes, _isDynamicExport, _extractStreamReturnType, _extractDynamicFactoryParams } from './extract-types.js';
import { _extractAggregateWindows, _extractRoomInfo, _extractMultiplayerInfo, _liveSource } from './extract-options.js';
import { LIVE_EXPORT_RE, VALIDATED_EXPORT_RE, STREAM_EXPORT_RE, GUARD_EXPORT_RE, DYNAMIC_STREAM_RE, CRON_EXPORT_RE, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE, DERIVED_EXPORT_RE, DYNAMIC_DERIVED_RE, ROOM_EXPORT_RE, MULTIPLAYER_EXPORT_RE, SMOOTH_EXPORT_RE, DOC_EXPORT_RE, WEBHOOK_EXPORT_RE, WEBHOOK_INBOUND_EXPORT_RE, WEBHOOK_OUTBOUND_EXPORT_RE, CHANNEL_EXPORT_RE, DYNAMIC_CHANNEL_RE, RATE_LIMIT_EXPORT_RE, EFFECT_EXPORT_RE, AGGREGATE_EXPORT_RE, FLAG_EXPORT_RE, LOCK_EXPORT_RE, PUBLIC_EXPORT_RE, PUBLIC_COMMENT_RE, IDEMPOTENT_EXPORT_RE, VOLATILE_EXPORT_RE, BREAKER_EXPORT_RE, SCOPED_EXPORT_RE } from './patterns.js';

// The `.load()` SSR-degradation options, shared across every generated stream
// kind so the documented `fallback` / `onError` stay typed in one place
// (mirrors the internal `__directCall` options type in server.d.ts).
const LOAD_OPTS = "{ args?: any[]; user?: import('svelte-realtime/server').RegisteredUser; fallback?: any; onError?: (err: any) => void }";

/**
 * Use the same member selection as the client stubs. Type queries preserve
 * module-local payload types without loading server code in the browser.
 * @param {string} name
 * @param {string | null} module
 * @param {ReturnType<typeof _extractRoomInfo> | ReturnType<typeof _extractMultiplayerInfo>} info
 */
function roomDeclaration(name, module, info) {
	const room = module && `typeof import(${JSON.stringify(module)}).${name}`;
	const args = room ? `import('svelte-realtime/server').RoomClientArgs<${room}>` : 'any[]';
	const dataArgs = room ? `import('svelte-realtime/server').RoomClientArgs<${room}, true>` : 'any[]';
	const stream = `(...args: ${args}) => StreamStore<any>`;
	const rpc = "ReturnType<typeof import('svelte-realtime/client').__rpc>";
	const members = [`data: (...args: ${dataArgs}) => StreamStore<any>`];
	if (info.hasPresence) members.push(`presence: ${stream}`);
	if (info.hasCursors) members.push(`cursors: ${stream}`);
	if (info.hasOwner) members.push(`owner: ${stream}`);
	if ('isEnumerable' in info) {
		if (info.isEnumerable) members.push("rooms: () => import('svelte-realtime/rooms').RoomsList");
	} else {
		const fields = info.typing || info.hasLocks || info.selections;
		members.push("status: import('svelte-realtime/client').CurrentReadable<string>", `move: ${rpc}`, `reportViewport: ${rpc}`);
		if (fields) members.push(`_setField: ${rpc}`);
		if (info.reactions) members.push(`reactions: ${stream}`, `_emitReaction: ${rpc}`);
		else members.push('reactions: any[]');
		// __mpFields supplies empty views and no-op methods even without a roster.
		members.push('typing: any[]', 'locks: Record<string, any>', 'selections: Record<string, any>');
		for (const method of ['setTyping', 'acquireLock', 'releaseLock', 'setSelection', 'react']) {
			members.push(`${method}: (...args: any[]) => void`);
		}
		if (info.hasPresence || info.hasCursors || fields || info.reactions || info.hasOwner) {
			members.push("identify: (key: import('svelte-realtime/multiplayer').LocalKey) => void",
				"room: (...args: any[]) => import('svelte-realtime/multiplayer').MultiplayerRoom",
				"watch: (...args: any[]) => import('svelte-realtime/multiplayer').MultiplayerView");
		}
	}
	for (const action of info.actions) {
		// Keep the RPC helpers without adding back the catch-all call signature.
		const signature = room
			? `import('svelte-realtime/server').RoomClientAction<${room}, ${JSON.stringify(action)}> & Omit<${rpc}, never>`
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
 * For TS files, attempts to extract real parameter/return types.
 * For JS files, falls back to `any`.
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
		let needsStreamStore = false;
		let needsRpcError = false;
		let needsUploadHandle = false;

		// Detect live() exports
		let match;
		LIVE_EXPORT_RE.lastIndex = 0;
		while ((match = LIVE_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (isTS) {
				const sig = _extractFunctionSignature(source, name);
				exports.push(`  export const ${name}: ${sig};`);
			} else {
				exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
			}
		}

		// Public markers produce the same client RPC shape as live().
		PUBLIC_EXPORT_RE.lastIndex = 0;
		while ((match = PUBLIC_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			const sig = isTS
				? _extractFunctionSignatureFor(source, name, 'live\\.public', 0)
				: '(...args: any[]) => Promise<any>';
			exports.push(`  export const ${name}: ${sig};`);
		}

		// Detect live.validated() exports - extract real types for TS
		VALIDATED_EXPORT_RE.lastIndex = 0;
		while ((match = VALIDATED_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			// Only add if not already detected by LIVE_EXPORT_RE
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				if (isTS) {
					const sig = _extractFunctionSignatureFor(source, name, 'live\\.validated', 1);
					exports.push(`  export const ${name}: ${sig};`);
				} else {
					exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
				}
			}
		}

		// Extract thrown LiveError codes for typed error unions
		const errorCodes = _extractErrorCodes(source);
		if (errorCodes.length > 0) {
			needsRpcError = true;
			// JSON.stringify, not a raw `'${c}'`: the extractor happens to restrict
			// codes to \w+ today, so a raw interpolation is safe only by accident.
			// Quoting here keeps the invariant (every generated string literal is
			// escaped) true on its own terms if that pattern ever widens.
			const union = errorCodes.map(c => JSON.stringify(c)).join(' | ');
			exports.push(`  export type ErrorCode = ${union};`);
		}

		// Detect live.stream() exports
		STREAM_EXPORT_RE.lastIndex = 0;
		while ((match = STREAM_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			needsStreamStore = true;
			const isDynamic = _isDynamicExport(source, name, 'live\\.stream');
			if (isTS) {
				const returnType = _extractStreamReturnType(source, name);
				const storeType = `StreamStore<${returnType} | undefined>`;
				const loadSig = `{ load(platform: any, options?: ${LOAD_OPTS}): Promise<${returnType}> }`;
				if (isDynamic) {
					const factoryParams = _extractDynamicFactoryParams(source, name, 'live\\.stream');
					exports.push(`  export const ${name}: (${factoryParams} => ${storeType}) & ${loadSig};`);
				} else {
					exports.push(`  export const ${name}: ${storeType} & ${loadSig};`);
				}
			} else {
				const loadSig = `{ load(platform: any, options?: ${LOAD_OPTS}): Promise<any> }`;
				if (isDynamic) {
					exports.push(`  export const ${name}: ((...args: any[]) => StreamStore<any>) & ${loadSig};`);
				} else {
					exports.push(`  export const ${name}: StreamStore<any> & ${loadSig};`);
				}
			}
		}

		// Detect live.channel() exports (same shape as streams)
		CHANNEL_EXPORT_RE.lastIndex = 0;
		while ((match = CHANNEL_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				needsStreamStore = true;
				const isDynamic = _isDynamicExport(source, name, 'live\\.channel');
				const loadSig = `{ load(platform: any, options?: ${LOAD_OPTS}): Promise<any> }`;
				if (isDynamic) {
					if (isTS) {
						const factoryParams = _extractDynamicFactoryParams(source, name, 'live\\.channel');
						exports.push(`  export const ${name}: (${factoryParams} => StreamStore<any>) & ${loadSig};`);
					} else {
						exports.push(`  export const ${name}: ((...args: any[]) => StreamStore<any>) & ${loadSig};`);
					}
				} else {
					exports.push(`  export const ${name}: StreamStore<any> & ${loadSig};`);
				}
			}
		}

		// Detect live.derived() exports (read-only stream, static or dynamic)
		DERIVED_EXPORT_RE.lastIndex = 0;
		while ((match = DERIVED_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				needsStreamStore = true;
				const isDynamic = _isDynamicExport(source, name, 'live\\.derived');
				const loadSig = `{ load(platform: any, options?: ${LOAD_OPTS}): Promise<any> }`;
				if (isDynamic) {
					if (isTS) {
						const factoryParams = _extractDynamicFactoryParams(source, name, 'live\\.derived');
						exports.push(`  export const ${name}: (${factoryParams} => StreamStore<any>) & ${loadSig};`);
					} else {
						exports.push(`  export const ${name}: ((...args: any[]) => StreamStore<any>) & ${loadSig};`);
					}
				} else {
					exports.push(`  export const ${name}: StreamStore<any> & ${loadSig};`);
				}
			}
		}

		// Detect live.aggregate() exports (read-only stream)
		AGGREGATE_EXPORT_RE.lastIndex = 0;
		while ((match = AGGREGATE_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				needsStreamStore = true;
				const windowKeys = _extractAggregateWindows(source, name);
				if (windowKeys && windowKeys.length > 0) {
					// Windowed: emit a namespace shape with one StreamStore
					// per window. Each window has its own .load(platform).
					const memberLines = windowKeys.map(wn =>
						`    ${JSON.stringify(wn)}: StreamStore<any> & { load(platform: any, options?: ${LOAD_OPTS}): Promise<any> };`
					).join('\n');
					exports.push(`  export const ${name}: {\n${memberLines}\n  };`);
				} else {
					exports.push(`  export const ${name}: StreamStore<any> & { load(platform: any, options?: ${LOAD_OPTS}): Promise<any> };`);
				}
			}
		}

		// Detect live.flag() exports (readable set-merge stream)
		FLAG_EXPORT_RE.lastIndex = 0;
		while ((match = FLAG_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				needsStreamStore = true;
				exports.push(`  export const ${name}: StreamStore<any> & { load(platform: any, options?: ${LOAD_OPTS}): Promise<any> };`);
			}
		}

		// Detect live.binary() exports
		BINARY_EXPORT_RE.lastIndex = 0;
		while ((match = BINARY_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				exports.push(`  export const ${name}: (buffer: ArrayBuffer | ArrayBufferView, ...args: any[]) => Promise<any>;`);
			}
		}

		// Detect live.upload() exports
		UPLOAD_EXPORT_RE.lastIndex = 0;
		while ((match = UPLOAD_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				needsUploadHandle = true;
				exports.push(`  export const ${name}: (source: Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>, ...args: any[]) => UploadHandle<any>;`);
			}
		}

		// Detect live.rateLimit() exports - extract real types for TS
		RATE_LIMIT_EXPORT_RE.lastIndex = 0;
		while ((match = RATE_LIMIT_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				if (isTS) {
					const sig = _extractFunctionSignatureFor(source, name, 'live\\.rateLimit', 1);
					exports.push(`  export const ${name}: ${sig};`);
				} else {
					exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
				}
			}
		}

		// Detect live.lock() exports - the inner handler is the second arg of
		// live.lock(keyOrConfig, fn), so the function-signature extractor
		// reads from arg index 1.
		LOCK_EXPORT_RE.lastIndex = 0;
		while ((match = LOCK_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				if (isTS) {
					const sig = _extractFunctionSignatureFor(source, name, 'live\\.lock', 1);
					exports.push(`  export const ${name}: ${sig};`);
				} else {
					exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
				}
			}
		}

		// Detect live.idempotent() exports - inner handler at arg index 1.
		IDEMPOTENT_EXPORT_RE.lastIndex = 0;
		while ((match = IDEMPOTENT_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				if (isTS) {
					const sig = _extractFunctionSignatureFor(source, name, 'live\\.idempotent', 1);
					exports.push(`  export const ${name}: ${sig};`);
				} else {
					exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
				}
			}
		}

		// Detect live.volatile() exports - inner handler at arg index 0
		// (same shape as plain live()). The .fireAndForget(...) method is
		// attached by the __rpc(...) factory itself, so the generated stub
		// types as the plain RPC signature; users get the method at runtime.
		VOLATILE_EXPORT_RE.lastIndex = 0;
		while ((match = VOLATILE_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				if (isTS) {
					const sig = _extractFunctionSignatureFor(source, name, 'live\\.volatile', 0);
					exports.push(`  export const ${name}: ${sig};`);
				} else {
					exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
				}
			}
		}

		// Detect live.breaker() and live.scoped() RPC exports - inner handler at arg index 1.
		for (const [re, apiName] of /** @type {const} */ ([[BREAKER_EXPORT_RE, 'live\\.breaker'], [SCOPED_EXPORT_RE, 'live\\.scoped']])) {
			re.lastIndex = 0;
			while ((match = re.exec(scan)) !== null) {
				const name = match[1];
				handledNames.add(name);
				if (!exports.some(e => e.includes(`export const ${name}:`))) {
					if (isTS) {
						const sig = _extractFunctionSignatureFor(source, name, apiName, 1);
						exports.push(`  export const ${name}: ${sig};`);
					} else {
						exports.push(`  export const ${name}: (...args: any[]) => Promise<any>;`);
					}
				}
			}
		}

		// Detect live.smooth() exports - the namespace carries the send paths
		// and the smooth(...) factory returning the predicted view.
		SMOOTH_EXPORT_RE.lastIndex = 0;
		while ((match = SMOOTH_EXPORT_RE.exec(scan)) !== null) {
			const name = match[1];
			handledNames.add(name);
			if (!exports.some(e => e.includes(`export const ${name}:`))) {
				exports.push(`  export const ${name}: { status: import('svelte-realtime/client').CurrentReadable<string>, smooth: (...args: [...any[], options: { binaryCommands?: boolean; center?: import('svelte-realtime/smooth').SmoothCenterOptions; [option: string]: any }]) => import('svelte-realtime/smooth').SmoothEntity, [member: string]: any };`);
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
				exports.push(`  export const ${name}: { status: import('svelte-realtime/client').CurrentReadable<string>, ${kind}: (...args: any[]) => import('svelte-realtime/doc').${viewType}, [member: string]: any };`);
			}
		}

		// Multiplayer and plain room namespaces share streams and scoped actions.
		for (const [pattern, extract] of /** @type {const} */ ([[MULTIPLAYER_EXPORT_RE, _extractMultiplayerInfo], [ROOM_EXPORT_RE, _extractRoomInfo]])) {
			pattern.lastIndex = 0;
			while ((match = pattern.exec(scan)) !== null) {
				const name = match[1];
				if (handledNames.has(name)) continue;
				handledNames.add(name);
				needsStreamStore = true;
				exports.push(roomDeclaration(name, isTS ? './' + rel + '.js' : null, extract(source, name)));
			}
		}

		// Warn about exports with non-path-safe names (after all valid names collected)
		_warnUnsafeExports(scan, `${dir}/${rel}`, handledNames);

		if (exports.length > 0) {
			// JSON.stringify the module name like every other codegen
			// interpolation: a crafted filename must not break out of
			// the module-name string and inject declaration text.
			declarations.push(`declare module ${JSON.stringify('$live/' + rel)} {`);
			if (needsStreamStore || needsRpcError || needsUploadHandle) {
				const clientImports = [];
				if (needsStreamStore) clientImports.push('StreamStore');
				if (needsRpcError) clientImports.push('RpcError');
				if (needsUploadHandle) clientImports.push('UploadHandle');
				declarations.push(`  import type { ${clientImports.join(', ')} } from 'svelte-realtime/client';`);
			}
			const includePlaceholder = !handledNames.has('empty');
			if (includePlaceholder) declarations.push(`  import type { CurrentReadable } from 'svelte-realtime/client';`);
			if (needsStreamStore || needsRpcError || needsUploadHandle) {
				declarations.push('');
			}
			declarations.push(...exports);
			if (includePlaceholder) declarations.push(`  export const empty: CurrentReadable<undefined>;`);
			declarations.push('}');
			declarations.push('');
		}
	}

	return declarations.join('\n');
}
