// @ts-check
import { parse } from '@babel/parser';
import { _readCached } from './source-cache.js';
import { _isDynamicExport } from './extract-types.js';
import { _liveSource, _extractFunctionTimeout, _extractStreamOptions, _extractChannelOptions, _extractAggregateWindows, _extractRoomInfo, _extractMultiplayerInfo } from './extract-options.js';
import { _declaredStreams, MERGE_KINDS } from './stream-parts.js';
import { _warnUnsafeExports } from './scanner.js';
import { _exportsName } from './hooks-exports.js';
import { RPC_EXPORT_PATTERNS, STREAM_EXPORT_RE, CRON_EXPORT_RE, BINARY_EXPORT_RE, UPLOAD_EXPORT_RE, DERIVED_EXPORT_RE, ROOM_EXPORT_RE, MULTIPLAYER_EXPORT_RE, SMOOTH_EXPORT_RE, DOC_EXPORT_RE, WEBHOOK_EXPORT_RE, WEBHOOK_INBOUND_EXPORT_RE, WEBHOOK_OUTBOUND_EXPORT_RE, CHANNEL_EXPORT_RE, EFFECT_EXPORT_RE, AGGREGATE_EXPORT_RE, FLAG_EXPORT_RE, PUBLIC_COMMENT_RE } from './patterns.js';

// Cursor methods stay callable without a cursor stream. Keep the RPC helpers
// and their return shapes without sending or applying optimistic changes.
export const _NOOP_RPC = `function $noopRpc() {
  const call = async () => {};
  call.fresh = call;
  call.with = () => call;
  call.send = call.fireAndForget = () => {};
  call.createOptimistic = (...args) => args.length === 2 ? call : call();
  return call;
}`;

/**
 * Generate client stubs for a live module.
 * @param {string} filePath
 * @param {string} modulePath
 * @param {string} dir
 * @param {number} [reconcileIntervalMs]
 * @param {Set<string>} [reported] - exports whose missing stub is already explained
 * @param {boolean} [lean] - use the stream client without the parts that a build
 *   adds by name, with only the merge kind each stream declares
 * @returns {string}
 */
export function _generateClientStubs(filePath, modulePath, dir, reconcileIntervalMs, reported, lean = false) {
	// Declarations are found in `scan` and read from `source` (see _liveSource).
	const { scan, text: source, publicMarked, hasDefault } = _liveSource(_readCached(filePath), `${dir}/${modulePath}`);

	/** @type {string[]} */
	const lines = [];
	/** @type {Set<string>} */
	const imports = new Set();
	/** @type {Set<string>} */
	const exportedNames = new Set();
	/** Count of live.room / live.multiplayer exports gated by their own guard (without a lobby list). */
	let selfGuardedRooms = 0;

	// Quote `modulePath/name` paths via JSON.stringify so an embedded `'`
	// or `"` in modulePath cannot break out of the generated single- /
	// double-quoted string literal in the client stub. modulePath is
	// derived from a filesystem walk and can contain quote characters on
	// platforms that allow them in filenames; routing through
	// JSON.stringify closes that path-injection break-out.
	/** @param {string} name */
	const safeModulePath = (name) => JSON.stringify(modulePath + '/' + name);
	const declared = lean ? _declaredStreams(source) : null;
	/** What makes a stream, or the streams of a topic with arguments. @param {boolean} dynamic */
	const streamImport = (dynamic) => !lean ? '__stream' : dynamic ? '__pageStreams as __streams' : '__pageStream as __stream';
	/**
	 * A stream of the module.
	 * @param {string} path @param {any} options @param {boolean} dynamic
	 * @param {{ merge: string, replay: boolean }} [known] - missing when its options could not be read
	 */
	const stream = (path, options, dynamic, known) => {
		imports.add(streamImport(dynamic));
		let kinds = '';
		if (lean) {
			const merge = declared && known?.merge === options.merge ? MERGE_KINDS[/** @type {keyof typeof MERGE_KINDS} */ (options.merge)] : undefined;
			imports.add(merge ?? '__allMerges');
			if (merge && known?.replay) imports.add('__replay');
			kinds = ', ' + (merge ? `{ ${options.merge}: ${merge}${known?.replay ? ', replay: __replay' : ''} }` : '__allMerges');
		}
		return `${lean && dynamic ? '__streams' : '__stream'}(${JSON.stringify(path)}, ${JSON.stringify(options)}${dynamic && !lean ? ', true' : ''}${kinds})`;
	};
	/** @param {string} name */
	const timeoutArgument = (name) => {
		const timeout = _extractFunctionTimeout(source, name);
		return timeout === undefined ? '' : ', ' + JSON.stringify({ timeout });
	};

	// Detect live() exports
	let match;
	// Track whether any live.public() export is present in the module - used
	// alongside the `// realtime-allow-public` comment to suppress the
	// "no _guard" build-time warning.
	let hasPublicExport = false;
	if (publicMarked) {
		hasPublicExport = true;
	}
	const hasPublicComment = PUBLIC_COMMENT_RE.test(source);
	for (const re of RPC_EXPORT_PATTERNS) {
		re.lastIndex = 0;
		while ((match = re.exec(scan)) !== null) {
			const name = match[1];
			if (!/^\w+$/.test(name)) continue;
			if (exportedNames.has(name)) continue;
			exportedNames.add(name);
			imports.add('__rpc');
			lines.push(`export const ${name} = __rpc(${safeModulePath(name)}${timeoutArgument(name)});`);
		}
	}

	// Detect live.stream() exports - check for dynamic vs static topic
	STREAM_EXPORT_RE.lastIndex = 0;
	while ((match = STREAM_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		exportedNames.add(name);
		const streamOptions = { ..._extractStreamOptions(source, name) };
		const timeout = _extractFunctionTimeout(source, name);
		if (timeout !== undefined) streamOptions.timeout = timeout;
		// A dynamic topic gives a function that passes its args.
		const isDynamic = _isDynamicExport(source, name, 'live\\.stream');
		lines.push(`export const ${name} = ${stream(modulePath + '/' + name, streamOptions, isDynamic, declared?.get(name))};`);
	}

	// Detect live.channel() exports - treated as streams on the client
	CHANNEL_EXPORT_RE.lastIndex = 0;
	while ((match = CHANNEL_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			const channelOpts = _extractChannelOptions(source, name);
			const isDynamic = _isDynamicExport(source, name, 'live\\.channel');
			lines.push(`export const ${name} = ${stream(modulePath + '/' + name, channelOpts, isDynamic, declared?.get(name))};`);
		}
	}

	// Detect live.binary() exports
	BINARY_EXPORT_RE.lastIndex = 0;
	while ((match = BINARY_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			imports.add('__binaryRpc');
			lines.push(`export const ${name} = __binaryRpc(${safeModulePath(name)}${timeoutArgument(name)});`);
		}
	}

	// Detect live.upload() exports
	UPLOAD_EXPORT_RE.lastIndex = 0;
	while ((match = UPLOAD_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			imports.add('__upload');
			lines.push(`export const ${name} = __upload(${safeModulePath(name)}${timeoutArgument(name)});`);
		}
	}

	// Detect live.derived() exports (treated as streams on the client)
	DERIVED_EXPORT_RE.lastIndex = 0;
	while ((match = DERIVED_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			const isDynamic = _isDynamicExport(source, name, 'live\\.derived');
			lines.push(`export const ${name} = ${stream(modulePath + '/' + name, { merge: 'set' }, isDynamic, declared?.get(name))};`);
		}
	}

	// Smoothed-entity exports: the namespace carries the command/sync send
	// paths and a smooth(...) factory. The factory's trailing argument is the
	// app's runtime options object (apply, initial, knobs) - it is forwarded
	// verbatim into the channel, never serialized into the stub. The channel
	// itself comes from the adapter (the same package the client connection
	// already rides), and the rune view class from the svelte-realtime/smooth
	// subpath. Runs before the room/multiplayer loops and claims the name.
	let smoothRuntimeImported = false;
	SMOOTH_EXPORT_RE.lastIndex = 0;
	while ((match = SMOOTH_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			imports.add('__rpc');
			imports.add('status as $smoothStatus');
			imports.add('__events');
			if (!smoothRuntimeImported) {
				lines.push(`import { createSmoothView as $createSmoothView } from 'svelte-realtime/smooth';`);
				// The channel looks for optional exports such as unwrapT16. Every
				// supported adapter has both network functions, and naming them
				// leaves the rest of its client out of the bundle.
				lines.push(`import * as $smoothAdapter from 'svelte-adapter-uws/plugins/smooth/client';`);
				lines.push(`import { bindIngress as $bindIngress, connect as $connect } from 'svelte-adapter-uws/client';`);
				lines.push(`const $smoothNetwork = { bindIngress: $bindIngress, connect: $connect };`);
				smoothRuntimeImported = true;
			}
			const smLines = [];
			smLines.push(`export const ${name} = {`);
			smLines.push(`  _command: __rpc(${JSON.stringify(modulePath + '/' + name + '/__smooth/command')}),`);
			smLines.push(`  _sync: __rpc(${JSON.stringify(modulePath + '/' + name + '/__smooth/sync')}),`);
			smLines.push(`  _center: __rpc(${JSON.stringify(modulePath + '/' + name + '/__smooth/center')}),`);
			smLines.push(`  _action: __rpc(${JSON.stringify(modulePath + '/' + name + '/__smooth/action')}),`);
			smLines.push(`  _shoot: __rpc(${JSON.stringify(modulePath + '/' + name + '/__smooth/shoot')}),`);
			smLines.push(`  _leave: __rpc(${JSON.stringify(modulePath + '/' + name + '/__smooth/leave')}),`);
			smLines.push(`  status: $smoothStatus,`);
			smLines.push(`  smooth(...args) {`);
			smLines.push(`    const target = { path: ${JSON.stringify(modulePath + '/' + name + '/__smooth/command')}, room: args.slice(0, -1) };`);
			smLines.push(`    return $createSmoothView($smoothAdapter, $smoothNetwork, ${name}, target, $smoothStatus, __events, args[args.length - 1] ?? {});`);
			smLines.push(`  },`);
			smLines.push(`};`);
			lines.push(smLines.join('\n'));
		}
	}

	// CRDT document exports: the namespace carries the sync/update/close send
	// paths and a factory named after the kind (doc/map/array) that builds
	// the reactive replica view. Updates ride the reliable no-reply `.send()`
	// (a dropped edit would desync the document; a buffered one merely
	// arrives late); mounts of the same document share one channel through
	// the rune layer's reference-counted cache. Runs before the
	// room/multiplayer loops and claims the name.
	let docRuntimeImported = false;
	DOC_EXPORT_RE.lastIndex = 0;
	while ((match = DOC_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		const kind = match[2];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			imports.add('__rpc');
			imports.add('status');
			if (!docRuntimeImported) {
				lines.push(`import { _acquireDoc } from 'svelte-realtime/doc';`);
				lines.push(`import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';`);
				docRuntimeImported = true;
			}
			const reconcileOption = reconcileIntervalMs === undefined ? '' : `reconcileIntervalMs: ${JSON.stringify(reconcileIntervalMs)}, `;
			const dLines = [];
			const updatePath = JSON.stringify(modulePath + '/' + name + '/__doc/update');
			dLines.push(`export const ${name} = {`);
			dLines.push(`  _sync: __rpc(${JSON.stringify(modulePath + '/' + name + '/__doc/sync')}),`);
			dLines.push(`  _update: __rpc(${updatePath}),`);
			dLines.push(`  _close: __rpc(${JSON.stringify(modulePath + '/' + name + '/__doc/close')}),`);
			dLines.push(`  status: status,`);
			dLines.push(`  ${kind}(...args) {`);
			dLines.push('    const argsKey = JSON.stringify(args);');
			dLines.push(`    return _acquireDoc(${JSON.stringify(modulePath + '/' + name)} + '\\u0000' + argsKey, ${JSON.stringify(kind)}, (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {`);
			dLines.push('      const roomArgs = JSON.parse(argsKey);');
			dLines.push('      let mountId;');
			dLines.push(`      return createCrdtChannel({ ${reconcileOption}transport: {`);
			dLines.push(`        ingress: { path: ${updatePath}, room: roomArgs }, canSendBinaryUpdate,`);
			dLines.push(`        sendUpdate: (bytes) => sendUpdate(${updatePath}, roomArgs, bytes, mountId, ${name}._update.send),`);
			dLines.push('        sync: async (sv, id) => {');
			dLines.push('          mountId = id;');
			dLines.push(`          const reply = await syncDoc(sv, id, (...a) => ${name}._sync(...roomArgs, ...a));`);
			dLines.push('          bindMount(reply?.topic, id, reply);');
			dLines.push('          return reply;');
			dLines.push('        },');
			dLines.push(`        close: (id) => ${name}._close.send(...roomArgs, id)`);
			dLines.push('      } });');
			dLines.push('    }, status);');
			dLines.push(`  },`);
			dLines.push(`};`);
			lines.push(dLines.join('\n'));
		}
	}

	// Detect live.multiplayer() exports - the room namespace plus the
	// aggregated connection status and the cursor move / reportViewport
	// methods. Runs before the room loop and marks the name so the room loop
	// (which guards on exportedNames) skips it - a single export is never
	// emitted twice.
	// Emit the rune-class import at most once per stub even when a module
	// declares several multiplayer exports, so the generated module never has a
	// duplicate import declaration.
	let mpRuntimeImported = false;
	let needsNoopRpc = false;
	MULTIPLAYER_EXPORT_RE.lastIndex = 0;
	while ((match = MULTIPLAYER_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			imports.add(streamImport(true));
			imports.add('__rpc');
			imports.add('status');
			imports.add('__mpFields');
			const mpInfo = _extractMultiplayerInfo(source, name);
			if (mpInfo.hasGuard && !mpInfo.isEnumerable) selfGuardedRooms++;
			// `others` / `cursors` / `me` aggregation needs the rune-class. It
			// composes the generated presence / cursor / status sub-streams, so
			// it is only constructed when a roster surface exists (presence or
			// cursors), a field surface (typing / selections / locks) is declared,
			// or reactions are enabled - all of which the room view hosts. The
			// class lives in a separate rune-aware subpath, not in
			// svelte-realtime/client, so its import is a standalone line.
			const hasField = mpInfo.typing || mpInfo.hasLocks || mpInfo.selections || mpInfo.reactions;
			const hasRoster = mpInfo.hasPresence || mpInfo.hasCursors || hasField || mpInfo.hasOwner;
			if (hasRoster) {
				if (!mpRuntimeImported) {
					lines.push(`import { MultiplayerRoom, localKeySource } from 'svelte-realtime/multiplayer';`);
					mpRuntimeImported = true;
				}
				const me = `_${name}_me`;
				lines.push(`let ${me};`);
				lines.push(`if (import.meta.hot) ${me} = import.meta.hot.data.${me};`);
				lines.push(`${me} ??= localKeySource();`);
				lines.push(`if (import.meta.hot) import.meta.hot.data.${me} = ${me};`);
			}
			const mpLines = [];
			mpLines.push(`export const ${name} = {`);
			// Namespace-level field-surface fallback (empty views + safe no-op
			// methods) for code that reads board.typing without entering a room.
			// board.room(...) hosts the live surfaces; the members below add the
			// data / presence / cursor streams and the send-path RPCs.
			mpLines.push(`  ...__mpFields(),`);
			mpLines.push(`  data: ${stream(modulePath + '/' + name + '/__data', mpInfo.dataOpts, true, declared?.get(name))},`);
			if (mpInfo.hasPresence) {
				mpLines.push(`  presence: ${stream(modulePath + '/' + name + '/__presence', { merge: 'presence' }, true, { merge: 'presence', replay: false })},`);
			}
			if (mpInfo.hasCursors) {
				mpLines.push(`  cursors: ${stream(modulePath + '/' + name + '/__cursors', { merge: 'cursor' }, true, { merge: 'cursor', replay: false })},`);
			}
			if (mpInfo.hasOwner) {
				mpLines.push(`  owner: ${stream(modulePath + '/' + name + '/__owner', { merge: 'set' }, true, { merge: 'set', replay: true })},`);
			}
			// The presence-field send path (typing / selections / locks) and the
			// reactions stream are emitted only when the export declares a field
			// surface, so a multiplayer export with no fields is unchanged.
			const hasPresenceField = mpInfo.typing || mpInfo.hasLocks || mpInfo.selections;
			if (hasPresenceField) {
				mpLines.push(`  _setField: __rpc(${JSON.stringify(modulePath + '/' + name + '/__presence/update')}),`);
			}
			if (mpInfo.reactions) {
				mpLines.push(`  reactions: ${stream(modulePath + '/' + name + '/__reactions', { merge: 'latest' }, true, { merge: 'latest', replay: false })},`);
				mpLines.push(`  _emitReaction: __rpc(${JSON.stringify(modulePath + '/' + name + '/__reaction/emit')}),`);
			}
			mpLines.push(`  status: status,`);
			if (mpInfo.canSendCursors) {
				mpLines.push(`  move: __rpc(${JSON.stringify(modulePath + '/' + name + '/__cursor/move')}),`);
				mpLines.push(`  reportViewport: __rpc(${JSON.stringify(modulePath + '/' + name + '/__cursor/reportViewport')}),`);
			} else {
				needsNoopRpc = true;
				mpLines.push(`  move: $noopRpc(),`, `  reportViewport: $noopRpc(),`);
			}
			for (const action of mpInfo.actions) {
				mpLines.push(`  ${action}: __rpc(${JSON.stringify(modulePath + '/' + name + '/__action/' + action)}),`);
			}
			if (hasRoster) {
				// identify(key) names the local user once; me + self-exclusion
				// light up. room(...args) joins the room and builds the
				// aggregated reactive view over the per-room presence / cursor
				// sub-streams, forwarding the room args to each; watch(...args)
				// builds the same view without joining or sending. The object is
				// fully assigned before either can be called, so self-referencing
				// ${name} is safe.
				// A roster surface may declare presence without cursors (or the
				// reverse); the missing sub-stream falls back to a store that
				// pushes an empty list once, so the room always has both stores
				// to compose without a dangling member reference.
				const emptyStore = `{ subscribe: (fn) => { fn([]); return () => {}; } }`;
				const presenceArg = mpInfo.hasPresence ? `${name}.presence(...args)` : emptyStore;
				const cursorsArg = mpInfo.hasCursors ? `${name}.cursors(...args)` : emptyStore;
				// Static deps hold for every room of the export. The rest depend on
				// the room args, so they are built by `bind`, which the room calls
				// again when an args getter (room(() => id)) names another room.
				const staticDeps = [
					`me: _${name}_me`,
					`status: status`
				];
				// The view deps are what both room() and watch() read: the roster,
				// the cursors, the field projections and the owner.
				const viewDeps = [
					`presence: ${presenceArg}`,
					`cursors: ${cursorsArg}`
				];
				// The send deps publish as the caller, so only room() gets them.
				// Each binds the room args, then the room layers in the field-
				// specific shape. typing / lock acquire / release are awaitable
				// (the ack surfaces an error); the selection drag is fire-and-
				// forget so a high-frequency drag drops under backpressure rather
				// than queueing. Reactions ride their own stream and emit.
				// A joined room sends through the bare RPCs: the room holds its own
				// sends for the join, and the namespace members below are wrapped to
				// wait for the same join.
				const sends = mpInfo.joins || mpInfo.canSendCursors ? `_${name}_sends` : name;
				const sendDeps = mpInfo.canSendCursors ? [
					`move: (...a) => ${sends}.move.fireAndForget(...args, ...a)`,
					`reportViewport: (...a) => ${sends}.reportViewport.fireAndForget(...args, ...a)`
				] : [];
				if (mpInfo.typing || mpInfo.selections || mpInfo.hasLocks) {
					sendDeps.push(`restorePresence: (...a) => ${sends}._setField(...args, ...a)`);
				}
				if (mpInfo.typing) {
					sendDeps.push(`setTyping: (...a) => ${sends}._setField(...args, ...a)`);
				}
				if (mpInfo.selections) {
					sendDeps.push(`setSelection: (...a) => ${sends}._setField.fireAndForget(...args, ...a)`);
					// The mode ('offset' | 'crdt') tells the room whether to send/resolve
					// selections as raw offsets or as live.doc-anchored positions.
					staticDeps.push(`selections: ${JSON.stringify(mpInfo.selections)}`);
				}
				if (mpInfo.hasLocks) {
					sendDeps.push(`acquireLock: (...a) => ${sends}._setField(...args, ...a)`);
					sendDeps.push(`releaseLock: (...a) => ${sends}._setField(...args, ...a)`);
				}
				if (mpInfo.reactions) {
					viewDeps.push(`reactions: ${name}.reactions(...args)`);
					sendDeps.push(`react: (...a) => ${sends}._emitReaction.fireAndForget(...args, ...a)`);
				}
				if (mpInfo.hasOwner) {
					viewDeps.push(`owner: ${name}.owner(...args)`);
				}
				// Holding the room's data stream is what joins the room: membership
				// (a roster entry others see, a claim on ownership) is acquired by
				// that subscription alone, and the presence stream only observes.
				// An app that also renders ${name}.data(...args) shares the cached
				// store, so it stays one subscription and one load. watch() never
				// holds it: an observer is on nobody's roster. A config whose
				// presence or owner the build cannot rule out joins too: a
				// needless join costs one data load, a missed one drops every
				// send from the room.
				const joinDeps = mpInfo.joins
					? [`membership: ${name}.data(...args)`, `membershipFactory: ${name}.data`]
					: [];
				const build = (bound, flags = '') => `new MultiplayerRoom({ ${staticDeps.join(', ')}, ${flags}args, bind: (args) => ({ ${bound.join(', ')} }) })`;
				mpLines.push(`  identify(key) { _${name}_me.set(key); },`);
				mpLines.push(`  room(...args) { return ${build([...viewDeps, ...joinDeps, ...sendDeps], 'oneWayCursors: true, ')}; },`);
				mpLines.push(`  watch(...args) { return ${build(viewDeps)}; },`);
			}
			mpLines.push(`};`);
			const cursorArity = mpInfo.topicArgs === undefined ? '' : `, ${mpInfo.topicArgs}`;
			if (mpInfo.canSendCursors && !hasRoster) {
				imports.add('__bindCursorRpc');
				for (const method of ['move', 'reportViewport']) {
					mpLines.push(`${name}.${method} = __bindCursorRpc(${name}.${method}, ${JSON.stringify(method)}${cursorArity});`);
				}
			} else if (hasRoster && (mpInfo.joins || mpInfo.canSendCursors)) {
				// board.move(id, ...) and the other namespace sends, called directly
				// while a view holds the same room (a mount effect beside
				// board.room(() => id)), wait for that view's join like its own
				// sends do; with no view holding the room they send as before.
				const held = mpInfo.canSendCursors ? [['move', 'move'], ['reportViewport', 'reportViewport']] : [];
				if (hasPresenceField) held.push(['_setField', 'field']);
				if (mpInfo.reactions) held.push(['_emitReaction', 'react']);
				if (held.length) mpLines.push(`const _${name}_sends = { ${held.map(([member]) => `${member}: ${name}.${member}`).join(', ')} };`);
				for (const [member, kind] of held) {
					const arity = (kind === 'move' || kind === 'reportViewport') ? cursorArity : '';
					mpLines.push(`${name}.${member} = MultiplayerRoom.bindRpc(_${name}_sends.${member}, ${JSON.stringify(kind)}, ${name}.data${arity});`);
				}
			}
			lines.push(mpLines.join('\n'));
		}
	}

	if (needsNoopRpc) lines.push(_NOOP_RPC);

	// Detect live.room() exports - generates data stream + presence stream + cursor stream + actions
	// (and the lobby-browser `rooms()` view when the room opts into enumeration).
	let roomsRuntimeImported = false;
	ROOM_EXPORT_RE.lastIndex = 0;
	while ((match = ROOM_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			imports.add(streamImport(true));
			imports.add('__rpc');
			// Room generates a namespace object with data, presence, cursors, and actions
			// Extract room config to determine which sub-streams exist
			const roomInfo = _extractRoomInfo(source, name);
			if (roomInfo.hasGuard && !roomInfo.isEnumerable) selfGuardedRooms++;
			if (roomInfo.isEnumerable && !roomsRuntimeImported) {
				lines.push(`import { RoomsList } from 'svelte-realtime/rooms';`);
				roomsRuntimeImported = true;
			}
			const roomLines = [];
			roomLines.push(`export const ${name} = {`);
			roomLines.push(`  data: ${stream(modulePath + '/' + name + '/__data', roomInfo.dataOpts, true, declared?.get(name))},`);
			if (roomInfo.hasPresence) {
				roomLines.push(`  presence: ${stream(modulePath + '/' + name + '/__presence', { merge: 'presence' }, true, { merge: 'presence', replay: false })},`);
			}
			if (roomInfo.hasCursors) {
				roomLines.push(`  cursors: ${stream(modulePath + '/' + name + '/__cursors', { merge: 'cursor' }, true, { merge: 'cursor', replay: false })},`);
			}
			if (roomInfo.hasOwner) {
				roomLines.push(`  owner: ${stream(modulePath + '/' + name + '/__owner', { merge: 'set' }, true, { merge: 'set', replay: true })},`);
			}
			// Lobby-browser view (opt-in): a per-export enumeration stream of the
			// active rooms, wrapped in the RoomsList rune. `game.rooms()` takes no
			// args (it lists the whole export); `.list()` is the one-shot snapshot.
			if (roomInfo.isEnumerable) {
				roomLines.push(`  rooms: () => new RoomsList({ stream: ${stream(modulePath + '/' + name + '/__rooms', { merge: 'crud', key: 'topic' }, true, { merge: 'crud', replay: false })}(), list: __rpc(${JSON.stringify(modulePath + '/' + name + '/__roomsSync')}) }),`);
			}
			// Actions are RPCs
			for (const action of roomInfo.actions) {
				roomLines.push(`  ${action}: __rpc(${JSON.stringify(modulePath + '/' + name + '/__action/' + action)}),`);
			}
			roomLines.push(`};`);
			lines.push(roomLines.join('\n'));
		}
	}

	// Detect live.aggregate() exports (treated as streams on the client)
	AGGREGATE_EXPORT_RE.lastIndex = 0;
	while ((match = AGGREGATE_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			const windowKeys = _extractAggregateWindows(source, name);
			if (windowKeys && windowKeys.length > 0) {
				// Windowed: emit a namespace object with one __stream per
				// declared window. Each window gets its own path so the
				// server registers it independently and clients subscribe
				// to the per-window output topic.
				const aggLines = [];
				aggLines.push(`export const ${name} = {`);
				for (const wn of windowKeys) {
					const safeWn = JSON.stringify(wn);
					aggLines.push(`  ${safeWn}: ${stream(modulePath + '/' + name + '/__window/' + wn, { merge: 'set' }, false, declared?.get(name))},`);
				}
				aggLines.push(`};`);
				lines.push(aggLines.join('\n'));
			} else {
				lines.push(`export const ${name} = ${stream(modulePath + '/' + name, { merge: 'set' }, false, declared?.get(name))};`);
			}
		}
	}

	// Detect live.flag() exports (readable set-merge stream on the client)
	FLAG_EXPORT_RE.lastIndex = 0;
	while ((match = FLAG_EXPORT_RE.exec(scan)) !== null) {
		const name = match[1];
		if (!/^\w+$/.test(name)) continue;
		if (!exportedNames.has(name)) {
			exportedNames.add(name);
			lines.push(`export const ${name} = ${stream(modulePath + '/' + name, { merge: 'set' }, false, { merge: 'set', replay: true })};`);
		}
	}

	// Only a client binding can replace the bundled placeholder. Server-only
	// exports count for the diagnostics below but supply no client stub.
	const callableExportCount = exportedNames.size;
	const reexport = exportedNames.has('empty') ? '' : `export { empty } from 'svelte-realtime/client';\n`;
	for (const re of [WEBHOOK_EXPORT_RE, WEBHOOK_INBOUND_EXPORT_RE, WEBHOOK_OUTBOUND_EXPORT_RE, CRON_EXPORT_RE, EFFECT_EXPORT_RE]) {
		re.lastIndex = 0;
		while ((match = re.exec(scan)) !== null) {
			exportedNames.add(match[1]);
		}
	}

	// Dev warnings for non-live exports
	const allExportRe = /export\s+(?:const|function|let|var|class)\s+(\w+)/g;
	allExportRe.lastIndex = 0;
	while ((match = allExportRe.exec(scan)) !== null) {
		const name = match[1];
		if (name === '_guard' || exportedNames.has(name) || reported?.has(name)) continue;
		if (name.startsWith('_')) {
			// Reserved names starting with _ (except _guard)
			console.warn(
				`[svelte-realtime] ${dir}/${modulePath} exports '${name}' starting with _ - reserved for internal use\n  See: https://svti.me/rpc`
			);
			continue;
		}
		console.warn(
			`[svelte-realtime] ${dir}/${modulePath} exports '${name}' which is not wrapped in live() - it won't be callable from the client. Did you forget live()?\n  See: https://svti.me/rpc`
		);
	}

	// Warn about exports with non-path-safe names
	_warnUnsafeExports(scan, `${dir}/${modulePath}`, exportedNames);

	const hasGuard = _exportsName(_readCached(filePath), filePath, '_guard')
		?? /\bexport\s+(?:async\s+)?(?:const|let|var|function|class)\s+_guard\b|\bexport\s*\{[^}]*\b_guard\b/.test(scan);

	if (exportedNames.size === 0 && !hasGuard && !hasDefault) {
		// Only warn "no live exports" if the file truly has none --
		// don't emit this when exports exist but were skipped due to invalid names
		// (those already got their own warning from _warnUnsafeExports).
		const hasAnyLiveExport = /export\s+const\s+[\w$]+\s*=\s*live[\s.(]/g.test(scan);
		if (!hasAnyLiveExport) {
			console.warn(
				`[svelte-realtime] ${dir}/${modulePath} has no live() or live.stream() exports\n  See: https://svti.me/start`
			);
		}
	}

	// Build-time nudge: a module with live() exports but no `_guard`
	// is opting into the framework's default-allow posture (everybody who
	// can connect may call any registered handler). That is the
	// correct default for "Hello, world" but is a foot-gun for apps that
	// forget to add an auth gate.
	//
	// Suppression:
	//   - export at least one `live.public(...)` (per-export intent, recommended)
	//   - add `// realtime-allow-public` anywhere in the source (module-wide opt-out)
	//   - export a `_guard`, declared in the file or imported (the framework auth gate)
	//   - every callable export is a `live.room` or `live.multiplayer` with its own
	//     `guard` and no lobby list (`meta` or `enumerable: true`)
	//
	// The warning is a soft nudge, not a hard error - runtime semantics
	// are unchanged.
	const allExportsSelfGuarded = callableExportCount > 0 && selfGuardedRooms === callableExportCount;
	if (exportedNames.size > 0 && !hasGuard && !hasPublicExport && !hasPublicComment && !allExportsSelfGuarded) {
		console.warn(
			`[svelte-realtime] ${dir}/${modulePath} has live() / live.stream() exports but no _guard. ` +
			`Everybody who can connect, signed in or not, may call its functions. ` +
			`Export a _guard to protect them, for example 'export const _guard = guard({ authenticated: true })', ` +
			`mark individual handlers as 'live.public(...)' to declare them intentionally open, ` +
			`or add '// realtime-allow-public' to the file to suppress this warning.\n` +
			`  See: https://svti.me/guard`
		);
	}

	const importLine = imports.size > 0
		? `import { ${[...imports].join(', ')} } from 'svelte-realtime/client';\n`
		: '';

	// Self-accept HMR: when the source file changes, handleHotUpdate
	// invalidates this virtual module and Vite re-executes it. The accept
	// directive turns that re-execution into an HMR update instead of a
	// full page reload. `import.meta.hot` is undefined in production /
	// non-Vite contexts, so the conditional is dead code there and Vite
	// strips it from the production bundle.
	const hmrAccept = `if (import.meta.hot) import.meta.hot.accept();\n`;

	let body = lines.join('\n') + '\n';
	// Vite 8 drops an unused object only when each call in it says it is pure,
	// so the streams of a room would stay on pages that do not show the room.
	if (lean) body = body.replace(/^(  \w+: )(?=__(?:rpc|streams?)\()/gm, '$1/* @__PURE__ */ ');
	return importLine + reexport + body + hmrAccept;
}

/**
 * Take a generated module apart when it has exports of several kinds. A bundler
 * keeps a module in one piece, so a page that only calls a function would load
 * the streams that another page shows, and a page with a list the code of a
 * smooth view or a multiplayer room that the same live file declares. So the
 * functions get a module of their own, and so does everything that needs more
 * than `svelte-realtime/client`. Returns null when there is nothing to separate.
 * @param {string} code - from _generateClientStubs
 * @param {string} modulePath
 * @returns {{ calls?: string, views?: string, rest: string } | null}
 */
export function _separateExports(code, modulePath) {
	const calls = [...code.matchAll(/^export const (\w+) = (__rpc|__binaryRpc)\(.*\);\n/gm)];
	const without = calls.reduce((text, [line]) => text.replace(line, () => ''), code);
	if (!/^export const /m.test(without)) return null;
	/** @param {string[]} names @param {string} part */
	const from = (names, part) => `export { ${names.join(', ')} } from ${JSON.stringify('$live/' + modulePath + '?' + part)};\n`;
	const { views, names, rest } = separateViews(without);
	if (calls.length === 0 && names.length === 0) return null;
	return {
		...(calls.length > 0 && { calls: `import { ${[...new Set(calls.map(call => call[2]))].join(', ')} } from 'svelte-realtime/client';\n` + calls.map(([line]) => line).join('') }),
		...(names.length > 0 && { views }),
		rest: (calls.length > 0 ? from(calls.map(call => call[1]), 'calls') : '') + (names.length > 0 ? from(names, 'views') : '') + rest
	};
}

/**
 * The exports that use an import from elsewhere or a statement beside them, and
 * the other ones. All of `code` is the rest when only one of the two is there.
 * @param {string} code
 * @returns {{ views: string, names: string[], rest: string }}
 */
function separateViews(code) {
	const whole = { views: '', names: [], rest: code };
	/** @param {any} node @param {Set<string>} [found] @returns {Set<string>} the variables that a statement uses */
	const used = (node, found = new Set()) => {
		if (Array.isArray(node)) node.forEach((item) => used(item, found));
		else if (typeof node?.type === 'string') {
			if (node.type === 'Identifier') found.add(node.name);
			for (const key in node) {
				const isName = !node.computed && ((key === 'property' && node.type === 'MemberExpression') || (key === 'key' && /^Object(?:Property|Method)$/.test(node.type)));
				if (!isName && key !== 'loc') used(node[key], found);
			}
		}
		return found;
	};
	const parsed = parse(code, { sourceType: 'module' }).program.body.map((/** @type {any} */ node) => ({
		node, text: code.slice(node.start, node.end) + '\n', uses: used(node),
		name: node.type === 'ExportNamedDeclaration' ? node.declaration?.declarations?.[0].id.name : undefined
	}));
	const client = parsed.find(({ node }) => node.type === 'ImportDeclaration' && node.source.value === 'svelte-realtime/client');
	const exported = parsed.filter(({ name }) => name !== undefined);
	// What stands beside the exports, such as the state that a room shares. The
	// line for hot updates and what the live file passes on stay with the rest.
	const beside = parsed.filter((one) => one !== client && one.name === undefined && !/^(?:if \(import\.meta\.hot\) import\.meta\.hot\.accept\(\)|export )/.test(one.text));
	const declared = new Set(beside.flatMap(({ node }) => [...(node.specifiers ?? []), ...(node.declarations ?? []).map((/** @type {any} */ one) => ({ local: one.id })), ...(node.id ? [{ local: node.id }] : [])].map(({ local }) => local.name)));
	const apart = exported.filter((one) => [...one.uses].some((name) => declared.has(name)) || beside.some(({ uses }) => uses.has(one.name)));
	if (!client || apart.length === 0 || apart.length === exported.length) return whole;
	/** @param {typeof parsed} statements */
	const assemble = (statements) => {
		const names = client.node.specifiers.filter((/** @type {any} */ { local }) => statements.some(({ uses }) => uses.has(local.name)));
		return `import { ${names.map((/** @type {any} */ { imported, local }) => imported.name === local.name ? local.name : imported.name + ' as ' + local.name).join(', ')} } from 'svelte-realtime/client';\n` + statements.map(({ text }) => text).join('');
	};
	return { views: assemble(parsed.filter((one) => beside.includes(one) || apart.includes(one))), names: apart.map(({ name }) => name), rest: assemble(parsed.filter((one) => one !== client && !beside.includes(one) && !apart.includes(one))) };
}
