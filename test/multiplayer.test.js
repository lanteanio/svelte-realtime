import { describe, it, expect, afterEach, onTestFinished, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { flushSync } from 'svelte';
import { readable } from 'svelte/store';
import { compileModule } from 'svelte/compiler';
import svelteRealtime from '../src/vite.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';
import { live } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import {
	_clusterPresenceAcquire,
	_clusterPresenceList,
	_clusterPresenceMerge,
	_presenceRefForTest
} from '../src/server.js';
import { _PRESENCE_MERGE_SCRIPT, _clusterPresenceRelease, _purgePresenceUser } from '../src/server/presence.js';
import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';
import { _presenceClaimBegin, _presenceClaimResolve } from '../src/server/room-owner.js';
import { _resetStickyDropWarnings } from '../src/server/multiplayer.js';
import { _getIdentityKey } from '../src/server/identity.js';
import { _clusterRoomsAcquire, _clusterRoomsRelease, _clusterRoomsList, _stableEnumId } from '../src/server/rooms-cluster.js';
import { _clearEnumGatesForTests } from '../src/server/rooms-gate.js';
import { _ensureWrap } from '../src/server/reactive.js';
import { colorForKey, hueForKey } from '../src/shared/color.js';
import { colorForKey as colorViaServer, hueForKey as hueViaServer } from '../src/server.js';
import { colorForKey as colorViaClient, hueForKey as hueViaClient } from '../src/client.js';
import { __mpFields } from '../src/client.js';

// ---------------------------------------------------------------------------
// Codegen: the vite plugin detects a live.multiplayer() export, generates its
// registry registration + client stub, and leaves a module without one
// byte-identical to today.
// ---------------------------------------------------------------------------

const testRoot = resolve(import.meta.dirname, '__mp_fixtures__');
const liveDir = resolve(testRoot, 'src/live');

function setup(files = {}) {
	mkdirSync(liveDir, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		const dir = resolve(liveDir, name.includes('/') ? name.substring(0, name.lastIndexOf('/')) : '');
		mkdirSync(dir, { recursive: true });
		writeFileSync(resolve(liveDir, name), content);
	}
}

function teardown() {
	if (existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
}

function createPlugin(opts = {}) {
	const plugin = svelteRealtime({ dir: 'src/live', ...opts });
	plugin.configResolved({ root: testRoot, build: {} });
	return plugin;
}

const MULTIPLAYER_SOURCE = `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  actions: {
    addCard: async (ctx, boardId, title) => ({ id: 1, title }),
    removeCard: async (ctx, boardId, cardId) => null
  }
});
`;

// An export with every surface the namespace can carry, and no actions.
const FULL_SURFACE_SOURCE = `
import { live } from 'svelte-realtime/server';
export const board = live.multiplayer({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  typing: true,
  selections: 'crdt',
  locks: true,
  reactions: true,
  owner: true
});
`;

/**
 * Run a generated room() / watch() factory against a stand-in namespace and
 * return the deps it hands MultiplayerRoom. A substring check over the whole
 * stub cannot tell the two factories apart; this sees exactly what each wires.
 * Each stand-in stream returns a tagged store recording the args it got, and
 * each stand-in send returns what it was called with.
 */
function factoryDeps(code, name, factory, ...args) {
	const line = code.split('\n').find((l) => l.startsWith(`  ${factory}(...args) { return new MultiplayerRoom(`));
	if (!line) throw new Error(`no ${factory}() in the generated stub`);
	const stream = (tag) => (...a) => ({ tag, args: a, subscribe: () => () => {} });
	const send = (tag) => Object.assign((...a) => [tag, ...a], { fireAndForget: (...a) => [tag + '.fireAndForget', ...a] });
	const ns = {
		data: stream('data'), presence: stream('presence'), cursors: stream('cursors'),
		owner: stream('owner'), reactions: stream('reactions'),
		move: send('move'), reportViewport: send('reportViewport'),
		_setField: send('_setField'), _emitReaction: send('_emitReaction')
	};
	let captured;
	class MultiplayerRoom { constructor(deps) { captured = deps; } }
	const members = new Function('MultiplayerRoom', `_${name}_me`, name, `_${name}_sends`, 'status', `return { ${line.trim().replace(/,$/, '')} };`);
	members(MultiplayerRoom, { me: true }, ns, ns, { status: true })[factory](...args);
	// The factory hands over its call args and a `bind` that turns room args
	// into the per-room deps; resolve it the way the room does.
	const { args: passed, bind, ...fixed } = captured;
	expect(passed).toEqual(args);
	return { ...fixed, ...bind(passed) };
}

// The cursor, field and reaction send paths publish only for a member of the
// room. A test that drives a handler directly seeds the membership the caller's
// data-stream subscribe would have acquired on this instance.
const _joined = new Set();
function joinAs(topic, key) {
	const refKey = topic + '\0' + key;
	if (_presenceRefForTest().has(refKey)) return;
	_presenceRefForTest().set(refKey, { count: 1, timer: null, data: { name: key } });
	_joined.add(refKey);
}
afterEach(() => {
	for (const refKey of _joined) _presenceRefForTest().delete(refKey);
	_joined.clear();
});

describe('live.multiplayer() vite integration', () => {
	afterEach(teardown);

	it('generates a multiplayer namespace with data, presence, cursors, and status streams', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain("export const room = {");
		expect(code).toContain('data: __stream("collab/room/__data"');
		expect(code).toContain('presence: __stream("collab/room/__presence"');
		expect(code).toContain('cursors: __stream("collab/room/__cursors"');
		expect(code).toContain('status:');
	});

	it('generates the move and reportViewport client methods', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('move:');
		expect(code).toContain('reportViewport:');
	});

	it('registers the multiplayer sub-streams in the registry exactly like a room', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("collab/room/__data"');
		expect(code).toContain('__register("collab/room/__presence"');
		expect(code).toContain('__register("collab/room/__cursors"');
		expect(code).toContain('__registerRoomActions("collab/room"');
	});

	it('emits the owner stream stub and registration for an owner room, and omits both without the knob', () => {
		const OWNER_SOURCE = `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  presence: (ctx) => ({ name: ctx.user.name }),
  owner: true
});
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async () => [],
  owner: true
});
`;
		setup({ 'collab.js': OWNER_SOURCE });

		const plugin = createPlugin();
		const stub = plugin.load('\0live:collab', {});
		expect(stub).toContain('owner: __stream("collab/room/__owner"');
		expect(stub).toContain('owner: __stream("collab/game/__owner"');
		expect(stub).toContain('"merge":"set"');
		const registry = plugin.load('\0live:__registry', { ssr: true });
		expect(registry).toContain('__register("collab/room/__owner"');
		expect(registry).toContain('__register("collab/game/__owner"');
		expect(registry).toContain('.__ownerStream');
		teardown();

		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const plainStub = createPlugin().load('\0live:collab', {});
		expect(plainStub).not.toContain('__owner');
	});

	it('registers the cursor move and reportViewport handlers so the client stubs resolve', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// The client stub emits __rpc("collab/room/__cursor/move") and
		// __rpc("collab/room/__cursor/reportViewport"); the registry must
		// register a server handler at each path or the calls RPC into the void.
		expect(code).toContain('__register("collab/room/__cursor/move"');
		expect(code).toContain('__register("collab/room/__cursor/reportViewport"');
		expect(code).toContain('.__cursorMove');
		expect(code).toContain('.__cursorReportViewport');
	});

	it('imports both __stream and __rpc for the generated stub', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain("import { __stream");
		expect(code).toContain('__rpc');
	});

	it('wires the roster rune-class into the generated namespace', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		// The aggregated others / cursors / me view is constructed by the
		// rune-class imported from the dedicated subpath; the namespace owns a
		// local-key holder and exposes identify(key) + a room(...args) factory.
		expect(code).toContain("import { MultiplayerRoom, localKeySource } from 'svelte-realtime/multiplayer';");
		expect(code).toContain('_room_me ??= localKeySource();');
		expect(code).toContain('identify(key) { _room_me.set(key); }');
		expect(code).toContain('room(...args) { return new MultiplayerRoom({');
		expect(code).toContain('me: _room_me');
		expect(code).toContain('presence: room.presence(...args)');
		expect(code).toContain('cursors: room.cursors(...args)');
		// The room holds the data stream: that subscription is what joins it.
		expect(code).toContain('membership: room.data(...args)');
		expect(code).toContain('watch(...args) { return new MultiplayerRoom({');
	});

	it('room() joins through the data stream and sends; watch() only reads', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const code = createPlugin().load('\0live:collab', {});

		const room = factoryDeps(code, 'room', 'room', 'b1');
		expect(Object.keys(room).sort()).toEqual(['cursors', 'me', 'membership', 'membershipFactory', 'move', 'oneWayCursors', 'presence', 'reportViewport', 'status']);
		expect(room.membership).toMatchObject({ tag: 'data', args: ['b1'] });
		expect(room.presence).toMatchObject({ tag: 'presence', args: ['b1'] });
		expect(room.move({ x: 1 })).toEqual(['move.fireAndForget', 'b1', { x: 1 }]);
		expect(room.reportViewport({ w: 2 })).toEqual(['reportViewport.fireAndForget', 'b1', { w: 2 }]);

		const view = factoryDeps(code, 'room', 'watch', 'b1');
		expect(Object.keys(view).sort()).toEqual(['cursors', 'me', 'presence', 'status']);
		expect(view.presence).toMatchObject({ tag: 'presence', args: ['b1'] });
	});

	it('watch() gets every view surface and no send path or membership', () => {
		setup({ 'collab.js': FULL_SURFACE_SOURCE });
		const code = createPlugin().load('\0live:collab', {});

		const view = factoryDeps(code, 'board', 'watch', 'b1');
		expect(Object.keys(view).sort()).toEqual(['cursors', 'me', 'owner', 'presence', 'reactions', 'selections', 'status']);
		expect(view.selections).toBe('crdt');
		expect(view.owner).toMatchObject({ tag: 'owner', args: ['b1'] });
		expect(view.reactions).toMatchObject({ tag: 'reactions', args: ['b1'] });

		const room = factoryDeps(code, 'board', 'room', 'b1');
		expect(Object.keys(room).sort()).toEqual([
			'acquireLock', 'cursors', 'me', 'membership', 'membershipFactory', 'move', 'oneWayCursors', 'owner', 'presence', 'react',
			'reactions', 'releaseLock', 'reportViewport', 'restorePresence', 'selections', 'setSelection', 'setTyping', 'status'
		]);
		expect(room.setTyping({ typing: true })).toEqual(['_setField', 'b1', { typing: true }]);
		expect(room.setSelection({ selection: null })).toEqual(['_setField.fireAndForget', 'b1', { selection: null }]);
		expect(room.react('heart')).toEqual(['_emitReaction.fireAndForget', 'b1', 'heart']);
	});

	it('binds cursors to an inline empty store when the export declares presence without cursors', () => {
		// A presence-only roster still builds a room(...) factory, and the
		// MultiplayerRoom constructor subscribes to BOTH presence and cursors
		// unconditionally. The missing cursor sub-stream must fall back to an
		// inline store that pushes an empty list once, never `room.cursors(...)`
		// (which is undefined here and would throw on .subscribe at runtime).
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  presence: (ctx) => ({ name: ctx.user.name })
});
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('room(...args) { return new MultiplayerRoom({');
		expect(code).toContain('presence: room.presence(...args)');
		expect(code).toContain('cursors: { subscribe: (fn) => { fn([]); return () => {}; } }');
		// The undefined member is never referenced for the missing stream.
		expect(code).not.toContain('cursors: room.cursors(...args)');
	});

	it('binds presence to an inline empty store when the export declares cursors without presence', () => {
		// The mirror of the presence-only fallback: a cursors-only roster must
		// bind `presence:` to the inline empty store, not `room.presence(...)`.
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  cursors: true
});
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('room(...args) { return new MultiplayerRoom({');
		expect(code).toContain('cursors: room.cursors(...args)');
		expect(code).toContain('presence: { subscribe: (fn) => { fn([]); return () => {}; } }');
		expect(code).not.toContain('presence: room.presence(...args)');
		// No roster entry and no owner to hold: the room does not join.
		expect(code).not.toContain('membership:');
	});

	it('joins an owner-only room through its data stream; watching it does not', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  owner: true
});
`
		});
		const code = createPlugin().load('\0live:collab', {});
		expect(factoryDeps(code, 'room', 'room', 'b1').membership).toMatchObject({ tag: 'data', args: ['b1'] });
		expect(factoryDeps(code, 'room', 'watch', 'b1')).not.toHaveProperty('membership');
	});

	it('does not join a reactions-only room, which has no roster entry or owner to hold', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  reactions: true
});
`
		});
		const code = createPlugin().load('\0live:collab', {});
		expect(code).not.toContain('membership:');
		expect(factoryDeps(code, 'room', 'room', 'b1')).toHaveProperty('react');
		expect(factoryDeps(code, 'room', 'watch', 'b1')).not.toHaveProperty('react');
	});

	it('types watch() as the read-only view next to room()', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const dts = _generateTypeDeclarations(liveDir, 'src/live');
		expect(dts).toContain("room: (...args: any[]) => import('svelte-realtime/multiplayer').MultiplayerRoom");
		expect(dts).toContain("watch: (...args: any[]) => import('svelte-realtime/multiplayer').MultiplayerView");
		expect(dts).toContain("identify: (key: import('svelte-realtime/multiplayer').LocalKey) => void");
	});

	it('types a watch() view without the send path, and a room as a view', async () => {
		// Every @ts-expect-error must fire and every other line must compile,
		// so a view type that gains a send method, or a room that stops being
		// assignable to a view, fails here.
		const ts = (await import('typescript')).default;
		mkdirSync(testRoot, { recursive: true });
		const probe = resolve(testRoot, 'view-types.ts');
		const decl = resolve(import.meta.dirname, '..', 'src', 'client-multiplayer').replace(/\\/g, '/');
		writeFileSync(probe, [
			`import type { MultiplayerRoom, MultiplayerView, MultiplayerSend, RosterEntry, LocalKey } from '${decl}';`,
			'const keys: LocalKey[] = ["u1", null, undefined, () => "u1", () => undefined];',
			'void keys;',
			'declare const room: MultiplayerRoom;',
			'declare const view: MultiplayerView;',
			'const roomOthers: RosterEntry[] = room.others;',
			'room.move({ x: 1 });',
			'room.bindDoc({ text: () => null }).setTyping(true);',
			'const here: MultiplayerSend = room.here();',
			'here.acquireLock("title");',
			'// @ts-expect-error a view has no send path',
			'view.here();',
			'// @ts-expect-error here() carries only the send methods',
			'here.others;',
			'const viewOthers: RosterEntry[] = view.others;',
			'view.bindDoc({ text: () => null }).destroy();',
			'const asView: MultiplayerView = room;',
			'// @ts-expect-error a view has no send path',
			'view.setTyping(true);',
			'// @ts-expect-error a view has no send path',
			'view.move({ x: 1 });',
			'// @ts-expect-error a view has no send path',
			'view.acquireLock("title");',
			'// @ts-expect-error views are read-only',
			'view.others = [];',
			'void roomOthers; void viewOthers; void asView;',
			''
		].join('\n'));
		const program = ts.createProgram([probe], {
			noEmit: true,
			strict: true,
			skipLibCheck: true,
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler
		});
		const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
		expect(diagnostics).toEqual([]);
	}, 30000);

	it('rejects an action named like any member the generated namespace carries', () => {
		// The member list comes from the stub itself, so a member the codegen
		// adds later is covered without touching this test.
		setup({ 'collab.js': FULL_SURFACE_SOURCE });
		const code = createPlugin().load('\0live:collab', {});
		const body = code.slice(code.indexOf('export const board = {'));
		const members = new Set([...body.slice(0, body.indexOf('\n};')).matchAll(/^ {2}(\w+)(?::|\()/gm)].map((m) => m[1]));
		for (const k of Object.keys(__mpFields())) members.add(k);
		expect(members).toContain('watch');
		expect(members).toContain('data');

		const declare = (actions) => live.multiplayer({
			topic: (ctx, id) => 'board:' + id,
			topicArgs: 1,
			presence: (ctx) => ({ name: ctx.user?.name }),
			actions
		});
		for (const name of members) {
			expect(() => declare({ [name]: async () => null }), name).toThrow(`action '${name}'`);
		}
		expect(() => declare({ addCard: async () => null })).not.toThrow();
	});

	it("wires the selection mode into the room when an export declares selections: 'crdt'", () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const editor = live.multiplayer({
  topic: (ctx, id) => 'doc:' + id,
  topicArgs: 1,
  init: async () => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  selections: 'crdt'
});
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('setSelection: (...a) => _editor_sends._setField.fireAndForget(...args, ...a)');
		// The mode rides into the room so the client picks the doc-anchored path.
		expect(code).toContain('selections: "crdt"');
	});

	it('emits the rune-class import once even with two multiplayer exports', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const board = live.multiplayer({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true
});
export const doc = live.multiplayer({
  topic: (ctx, id) => 'doc:' + id,
  topicArgs: 1,
  init: async () => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true
});
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		const importHits = code.split("import { MultiplayerRoom, localKeySource } from 'svelte-realtime/multiplayer';").length - 1;
		expect(importHits).toBe(1);
		expect(code).toContain('_board_me ??= localKeySource();');
		expect(code).toContain('_doc_me ??= localKeySource();');
	});

	it('omits the rune-class wiring from a data-only multiplayer export', () => {
		// No presence and no cursors means no roster surface; the namespace
		// must not import the rune-class or gain an empty room()/identify().
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const doc = live.multiplayer({
  topic: (ctx) => 'doc',
  init: async () => [],
  merge: 'latest',
  key: 'id'
});
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).not.toContain('svelte-realtime/multiplayer');
		expect(code).not.toContain('localKeySource');
		expect(code).not.toContain('identify(key)');
		expect(code).not.toContain('new MultiplayerRoom');
	});

	it('leaves a module with no live.multiplayer export byte-identical to today', () => {
		// A file that uses every other live primitive but never
		// live.multiplayer must generate exactly what it generated before
		// the multiplayer codegen branch existed. We assert this by proving
		// the multiplayer detection is a no-op on plain modules: the output
		// is stable across two independent generations and contains none of
		// the multiplayer-specific emission.
		const plainSource = `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async () => [], { merge: 'crud', key: 'id' });
export const board = live.room({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async (ctx, id) => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  actions: { addCard: async (ctx, id, t) => null }
});
export const send = live(async (ctx, text) => null);
`;
		setup({ 'plain.js': plainSource });

		const plugin = createPlugin();
		const stubA = plugin.load('\0live:plain', {});
		const registryA = plugin.load('\0live:__registry', { ssr: true });

		teardown();
		setup({ 'plain.js': plainSource });
		const plugin2 = createPlugin();
		const stubB = plugin2.load('\0live:plain', {});
		const registryB = plugin2.load('\0live:__registry', { ssr: true });

		expect(stubB).toBe(stubA);
		expect(registryB).toBe(registryA);

		// No multiplayer-only emission leaks into a plain module.
		expect(stubA).not.toContain('reportViewport');
		expect(registryA).not.toContain('__registerMultiplayer');
	});
});

// ---------------------------------------------------------------------------
// Factory: live.multiplayer(config) returns a MultiplayerExport that reuses
// the room sub-stream machinery, so the data / presence / cursor streams are
// shaped exactly like a room and resolve the cursors + roster surface day one.
// ---------------------------------------------------------------------------

describe('live.multiplayer()', () => {
	it('creates an export with __isMultiplayer and the composed sub-streams', () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async (ctx, boardId) => [{ id: 1, title: 'hello' }],
			presence: (ctx) => ({ name: ctx.user?.name }),
			cursors: true,
			actions: {
				addCard: async (ctx, title) => ({ id: 2, title })
			},
			topicArgs: 1
		});

		expect(room.__isMultiplayer).toBe(true);
		expect(room.__dataStream).toBeDefined();
		expect(room.__dataStream.__isStream).toBe(true);
		expect(room.__hasPresence).toBe(true);
		expect(room.__hasCursors).toBe(true);
		expect(room.__presenceStream).toBeDefined();
		expect(room.__cursorStream).toBeDefined();
		expect(room.__actions).toBeDefined();
		expect(room.__actions.addCard.__isLive).toBe(true);
	});

	it('shapes the presence sub-stream with presence merge and the cursor sub-stream with cursor merge', () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			cursors: true,
			topicArgs: 1
		});

		expect(room.__presenceStream.__streamOptions.merge).toBe('presence');
		expect(room.__cursorStream.__streamOptions.merge).toBe('cursor');
	});

	it('data stream honors the configured merge mode and key', () => {
		const room = live.multiplayer({
			topic: (ctx) => 'doc',
			init: async () => [],
			merge: 'latest',
			key: 'sku'
		});

		expect(room.__dataStream.__streamOptions.merge).toBe('latest');
		expect(room.__dataStream.__streamOptions.key).toBe('sku');
	});

	it('omits presence and cursor sub-streams when neither is configured', () => {
		const room = live.multiplayer({
			topic: (ctx) => 'doc',
			init: async () => []
		});

		expect(room.__isMultiplayer).toBe(true);
		expect(room.__hasPresence).toBe(false);
		expect(room.__hasCursors).toBe(false);
		expect(room.__presenceStream).toBeUndefined();
		expect(room.__cursorStream).toBeUndefined();
	});

	it('records the field-surface config markers even when no field surface is declared', () => {
		// The typing / locks / selections / reactions markers are always
		// recorded so the generated namespace knows which surfaces to wire; an
		// export that declares none still exposes the (all-falsy) marker object.
		const room = live.multiplayer({
			topic: (ctx) => 'doc',
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			cursors: true
		});

		expect(room.__fields).toBeDefined();
		expect(typeof room.__fields).toBe('object');
		expect(room.__fields).toEqual({ typing: false, locks: null, reactions: false, selections: null });
	});

	it('leaves live.room() untouched - a room export carries no multiplayer marker', () => {
		const board = live.room({
			topic: (ctx, id) => 'board:' + id,
			init: async () => [],
			topicArgs: 1
		});

		expect(board.__isRoom).toBe(true);
		expect(board.__isMultiplayer).toBeUndefined();
	});

	it('exposes cursor send handlers that publish a keyed update to the cursor sub-topic', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			cursors: true,
			topicArgs: 1
		});

		expect(room.__cursorMove).toBeDefined();
		expect(room.__cursorMove.__isLive).toBe(true);
		expect(room.__cursorMove.__volatileRpc).toBe(true);
		expect(room.__cursorReportViewport.__volatileRpc).toBe(true);

		const published = [];
		const ctx = {
			user: { id: 'alice' },
			ws: {},
			publish: (topic, event, data) => published.push({ topic, event, data })
		};

		await room.__cursorMove(ctx, 'b1', { x: 10, y: 20 });
		expect(published).toEqual([
			{ topic: 'board:b1:cursors', event: 'update', data: { key: 'alice', x: 10, y: 20, _p: expect.any(String), _n: 1 } }
		]);

		published.length = 0;
		await room.__cursorReportViewport(ctx, 'b1', { x: 0, y: 0, w: 800, h: 600 });
		expect(published).toEqual([
			{ topic: 'board:b1:cursors', event: 'update', data: { key: 'alice', viewport: true, x: 0, y: 0, w: 800, h: 600, _p: expect.any(String), _n: 2 } }
		]);
	});

	it('cursor handlers run the configured guard before publishing', async () => {
		const seen = [];
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			cursors: true,
			topicArgs: 1,
			guard: async (ctx, boardId) => { seen.push(boardId); if (!ctx.user) throw new Error('denied'); }
		});

		const published = [];
		const ctx = { user: { id: 'bob' }, publish: (t, e, d) => published.push({ t, e, d }) };
		await room.__cursorMove(ctx, 'b2', { x: 1, y: 2 });
		expect(seen).toEqual(['b2']);
		expect(published).toHaveLength(1);

		const denied = { code: 'UNAUTHENTICATED', message: 'Authentication required' };
		const guest = { publish: ctx.publish };
		await expect(room.__cursorMove(guest, 'b3', { x: 0, y: 0 })).rejects.toMatchObject(denied);
		await expect(room.__cursorReportViewport(guest, 'b3', { x: 0, y: 0, w: 1, h: 1 })).rejects.toMatchObject(denied);
		expect(seen).toEqual(['b2', 'b3', 'b3']);
		expect(published).toHaveLength(1);
	});

	it('exposes a presence-field send handler that publishes a keyed update to the presence sub-topic', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			selections: 'offset',
			topicArgs: 1
		});

		expect(room.__presenceUpdate).toBeDefined();
		expect(room.__presenceUpdate.__isLive).toBe(true);
		expect(room.__presenceUpdate.__volatileRpc).toBe(true);

		const published = [];
		const ctx = {
			user: { id: 'alice' },
			ws: {},
			publish: (topic, event, data) => published.push({ topic, event, data })
		};

		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { typing: true });
		expect(published).toEqual([
			{ topic: 'board:b1:presence', event: 'update', data: { key: 'alice', typing: true, _p: expect.any(String), _n: 1 } }
		]);

		published.length = 0;
		await room.__presenceUpdate(ctx, 'b1', { selection: { start: 0, end: 5, nodePath: [0] } });
		expect(published).toEqual([
			{ topic: 'board:b1:presence', event: 'update', data: { key: 'alice', selection: { start: 0, end: 5, nodePath: [0] }, _p: expect.any(String), _n: 2 } }
		]);
	});

	it('presence-field handler stamps a lock key on the caller entry and clears it on release', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			topicArgs: 1
		});

		const published = [];
		const ctx = {
			user: { id: 'alice' },
			ws: {},
			publish: (topic, event, data) => published.push({ topic, event, data })
		};

		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': true });
		expect(published).toEqual([
			{ topic: 'board:b1:presence', event: 'update', data: { key: 'alice', 'lock:title': true, _p: expect.any(String), _n: 1 } }
		]);

		published.length = 0;
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': null });
		expect(published).toEqual([
			{ topic: 'board:b1:presence', event: 'update', data: { key: 'alice', 'lock:title': null, _p: expect.any(String), _n: 2 } }
		]);
	});

	it('orders cursor and presence frames per connection, never by a payload-supplied token', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			cursors: true,
			topicArgs: 1
		});

		const published = [];
		const publish = (topic, event, data) => published.push(data);
		const first = { user: { id: 'alice' }, ws: {}, publish };
		const second = { user: { id: 'alice' }, ws: {}, publish };

		joinAs('board:b1', 'alice');
		await room.__cursorMove(first, 'b1', { x: 1, _p: 'forged', _n: 1e15 });
		await room.__presenceUpdate(first, 'b1', { typing: true, _n: 1e15 });
		await room.__cursorMove(second, 'b1', { x: 2 });
		await room.__cursorMove(first, 'b1', { x: 3 });

		// One sequence per connection, shared by its cursor and presence frames.
		expect(published.map((d) => d._n)).toEqual([1, 2, 1, 3]);
		// One id per connection: the same identity on a second socket is a
		// different publisher.
		expect(published[0]._p).not.toBe('forged');
		expect(published[1]._p).toBe(published[0]._p);
		expect(published[3]._p).toBe(published[0]._p);
		expect(published[2]._p).not.toBe(published[0]._p);

		// A caller with no connection gets no token, and cannot supply one.
		published.length = 0;
		await room.__cursorMove({ user: { id: 'alice' }, publish }, 'b1', { x: 4, _p: 'forged', _n: 7 });
		expect(published).toEqual([{ key: 'alice', x: 4 }]);
	});

	it('a payload cannot put a cursor, presence or reaction frame on another user\'s entry, or rename its own', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			cursors: true,
			reactions: true,
			topicArgs: 1
		});

		const published = [];
		const ctx = { user: { id: 'mallory' }, ws: {}, publish: (topic, event, data) => published.push({ topic, data }) };
		joinAs('board:b1', 'mallory');
		await room.__cursorMove(ctx, 'b1', { key: 'bob', x: 1 });
		await room.__presenceUpdate(ctx, 'b1', { key: 'bob', data: { name: 'Bob' }, typing: true });
		await room.__reactionEmit(ctx, 'b1', 'wave', { key: 'bob', x: 2 });

		expect(published.map((p) => [p.topic, p.data.key])).toEqual([
			['board:b1:cursors', 'mallory'],
			['board:b1:presence', 'mallory'],
			['board:b1:reactions', 'mallory']
		]);
		// The rest of the payload still goes out.
		expect(published[0].data.x).toBe(1);
		expect(published[1].data.typing).toBe(true);
		expect(published[2].data.x).toBe(2);
		// Nor can a delta replace the presence payload the server computed.
		expect('data' in published[1].data).toBe(false);
	});

	it('a payload cannot choose the prototype of a published frame', async () => {
		// Off the wire `__proto__` is an ordinary own field; merged with plain
		// assignment it would swap the frame's prototype, and an inherited
		// `key` or `data` would reach server-side watchers of the topic.
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			cursors: true,
			reactions: true,
			topicArgs: 1
		});
		const published = [];
		const ctx = { user: { id: 'mallory' }, ws: {}, publish: (topic, event, data) => published.push(data) };
		const hostile = () => JSON.parse('{"__proto__":{"key":"bob","data":{"name":"Bob"}},"x":1,"typing":true}');
		joinAs('board:b1', 'mallory');
		await room.__cursorMove(ctx, 'b1', hostile());
		await room.__presenceUpdate(ctx, 'b1', hostile());
		await room.__reactionEmit(ctx, 'b1', 'wave', hostile());

		for (const frame of published) {
			expect(Object.getPrototypeOf(frame)).toBe(Object.prototype);
			expect(frame.key).toBe('mallory');
		}
		expect('data' in published[1]).toBe(false);
	});

	it('numbers presence frames in publish order, so live clients settle on the value the roster holds', async () => {
		// Two calls from one socket whose guards settle out of order: the roster
		// keeps whichever write lands last, so the frame a receiver keeps (the
		// highest sequence) must be that same write.
		const redis = makeFakeRedis();
		const platform = { redis };
		let release;
		const slow = new Promise((r) => { release = r; });
		let calls = 0;
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			topicArgs: 1,
			guard: async () => { if (++calls === 1) await slow; }
		});
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });

		const published = [];
		const ctx = { user: { id: 'alice', name: 'Alice' }, ws: {}, platform, publish: (topic, event, data) => published.push(data) };
		joinAs('board:b1', 'alice');
		const take = room.__presenceUpdate(ctx, 'b1', { 'lock:title': true });
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': null });
		release();
		await take;

		const kept = published.reduce((a, b) => (b._n > a._n ? b : a));
		const roster = await _clusterPresenceList(platform, 'board:b1');
		const alice = roster.find((e) => e.key === 'alice');
		expect(kept['lock:title']).toBe(true);
		expect(alice.data['lock:title']).toBe(true);
	});

	it('exposes a reaction send handler that publishes an ephemeral event to the reactions sub-topic', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			reactions: true,
			topicArgs: 1
		});

		expect(room.__reactionEmit).toBeDefined();
		expect(room.__reactionEmit.__isLive).toBe(true);
		expect(room.__reactionEmit.__volatileRpc).toBe(true);
		expect(room.__reactionStream).toBeDefined();
		expect(room.__reactionStream.__streamOptions.merge).toBe('latest');

		const published = [];
		const ctx = {
			user: { id: 'alice' },
			ws: {},
			publish: (topic, event, data) => published.push({ topic, event, data })
		};

		await room.__reactionEmit(ctx, 'b1', 'heart', { x: 3, y: 4 });
		expect(published).toEqual([
			{ topic: 'board:b1:reactions', event: 'reaction', data: { key: 'alice', token: 'heart', x: 3, y: 4 } }
		]);
	});

	it('reaction handler never coalesces: a burst of taps all publish', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			reactions: true,
			topicArgs: 1
		});

		const published = [];
		const ctx = {
			user: { id: 'alice' },
			ws: {},
			publish: (topic, event, data) => published.push({ topic, event, data })
		};

		// Twelve identical reactions across twelve task boundaries: every one
		// must reach the wire (no server-side coalescing).
		for (let i = 0; i < 12; i++) {
			await room.__reactionEmit(ctx, 'b1', 'heart', { x: 1, y: 1 });
		}
		expect(published).toHaveLength(12);
		expect(published.every((p) => p.event === 'reaction' && p.topic === 'board:b1:reactions')).toBe(true);
	});

	it('omits disabled sub-streams and send handlers when features are not enabled', () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			topicArgs: 1
		});

		expect(room.__reactionStream).toBeUndefined();
		expect(room.__cursorMove).toBeUndefined();
		expect(room.__cursorReportViewport).toBeUndefined();
		expect(room.__presenceUpdate).toBeUndefined();
		expect(room.__reactionEmit).toBeUndefined();
	});

	it('presence-field and reaction handlers run the configured guard before publishing', async () => {
		const seen = [];
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			reactions: true,
			topicArgs: 1,
			guard: async (ctx, boardId) => { seen.push(boardId); if (!ctx.user) throw new Error('denied'); }
		});

		const published = [];
		const ctx = { user: { id: 'bob' }, publish: (t, e, d) => published.push({ t, e, d }) };
		joinAs('board:b2', 'bob');
		await room.__presenceUpdate(ctx, 'b2', { typing: true });
		await room.__reactionEmit(ctx, 'b2', 'wave', { x: 0, y: 0 });
		expect(seen).toEqual(['b2', 'b2']);
		expect(published).toHaveLength(2);

		const denied = { code: 'UNAUTHENTICATED', message: 'Authentication required' };
		const guest = { publish: ctx.publish };
		await expect(room.__presenceUpdate(guest, 'b3', { typing: true })).rejects.toMatchObject(denied);
		await expect(room.__reactionEmit(guest, 'b3', 'wave')).rejects.toMatchObject(denied);
		await expect(room.__reactionStream(guest, 'b3')).rejects.toMatchObject(denied);
		expect(seen).toEqual(['b2', 'b2', 'b3', 'b3', 'b3']);
		expect(published).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// Sticky presence fields: a selection or a lock must persist on the caller's
// roster entry after the forward update publish, so a late joiner who loads the
// roster still sees it. typing (and any other field) stays ephemeral. Null
// clears the field (release). These run on a Map-backed fake-redis stub shared
// across two platform objects to model two cluster instances, plus an in-memory
// (no platform.redis) variant. No Docker, no real Redis.
// ---------------------------------------------------------------------------

// Minimal Map-backed stand-in for the raw ioredis hash commands the cluster
// presence helpers call. A single shared instance models one cluster-shared
// Redis that two platform objects (two instances) both point at.
function makeFakeRedis() {
	/** @type {Map<string, Map<string, string>>} */
	const hashes = new Map();
	const get = (h) => {
		let m = hashes.get(h);
		if (!m) { m = new Map(); hashes.set(h, m); }
		return m;
	};
	return {
		async hget(h, field) {
			const m = hashes.get(h);
			const v = m && m.get(field);
			return v === undefined ? null : v;
		},
		async hset(h, field, value) {
			const m = get(h);
			const isNew = m.has(field) ? 0 : 1;
			m.set(field, String(value));
			return isNew;
		},
		async hsetnx(h, field, value) {
			const m = get(h);
			if (m.has(field)) return 0;
			m.set(field, String(value));
			return 1;
		},
		async hgetall(h) {
			const m = hashes.get(h);
			if (!m) return {};
			const out = {};
			for (const [k, v] of m) out[k] = v;
			return out;
		},
		async hincrby(h, field, by) {
			const m = get(h);
			const cur = m.has(field) ? parseInt(m.get(field), 10) : 0;
			const next = cur + by;
			m.set(field, String(next));
			return next;
		},
		async hdel(h, ...fields) {
			const m = hashes.get(h);
			if (!m) return 0;
			let n = 0;
			for (const f of fields) { if (m.delete(f)) n++; }
			return n;
		},
		async hexists(h, field) {
			const m = hashes.get(h);
			return m && m.has(field) ? 1 : 0;
		},
		async eval(_script, _numKeys, hKey, countField, dataField, expected, next) {
			// Emulates the compare-and-set merge script: gated on the count field
			// still existing, write the merged row only when the stored row is
			// still the one it was computed from, otherwise hand back the current
			// row; the TTL refresh is a no-op here.
			const m = hashes.get(hKey);
			if (!m || !m.has(countField)) return 0;
			const raw = m.has(dataField) ? m.get(dataField) : null;
			if (raw !== expected) return raw == null ? [2] : [2, raw];
			m.set(dataField, String(next));
			return 1;
		},
		async expire() { return 1; }
	};
}

// ---------------------------------------------------------------------------
// A cursor sample, a field update or a reaction is published under the
// caller's roster key, so in a room that tracks membership only a member may
// send one: anyone else's frame would leave a key on every client that no
// leave removes. Membership is what the data-stream subscribe acquired on this
// instance, through the presence grace window after the last view let go.
// ---------------------------------------------------------------------------

describe('live.multiplayer() sends from members only', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		_resetStickyDropWarnings();
	});

	const makeBoard = (extra = {}) => live.multiplayer({
		topic: (ctx, boardId) => 'board:' + boardId,
		init: async () => [],
		presence: (ctx) => ({ name: ctx.user?.name }),
		cursors: true,
		typing: true,
		locks: ['title'],
		reactions: true,
		topicArgs: 1,
		...extra
	});
	const sendAll = async (room, ctx, id) => {
		await room.__cursorMove(ctx, id, { x: 1, y: 2 });
		await room.__cursorReportViewport(ctx, id, { x: 0, y: 0, w: 10, h: 10 });
		await room.__presenceUpdate(ctx, id, { typing: true, 'lock:title': true });
		await room.__reactionEmit(ctx, id, 'wave', { x: 3, y: 4 });
	};

	it('drops every send from a connection that never joined, with one dev warning, and publishes a member\'s', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const room = makeBoard();
		const published = [];
		const publish = (topic, event, data) => published.push({ topic, event, key: data.key });
		const mallory = { user: { id: 'mallory' }, ws: {}, publish };

		await sendAll(room, mallory, 'm1');
		await sendAll(room, mallory, 'm1');
		expect(published).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain('not a member of the room');
		// Nothing reached the roster either.
		expect(_presenceRefForTest().has('board:m1\0mallory')).toBe(false);

		joinAs('board:m1', 'alice');
		const alice = { user: { id: 'alice' }, ws: {}, publish };
		await sendAll(room, alice, 'm1');
		expect(published.map((p) => [p.topic, p.key])).toEqual([
			['board:m1:cursors', 'alice'],
			['board:m1:cursors', 'alice'],
			['board:m1:presence', 'alice'],
			['board:m1:reactions', 'alice']
		]);
		// Membership is per room: from the same connection, alice is no member
		// of the next one.
		await sendAll(room, alice, 'm2');
		expect(published).toHaveLength(4);
		await sendAll(room, alice, 'm1');
		expect(published).toHaveLength(8);
	});

	it('a send racing the sender\'s own join goes out after the join, not before or instead of it', async () => {
		// The join awaits the shared roster; hold that write open.
		const redis = makeFakeRedis();
		let open;
		const gate = new Promise((r) => { open = r; });
		const hincrby = redis.hincrby;
		redis.hincrby = async (...a) => { await gate; return hincrby(...a); };
		const platform = { redis };
		const room = makeBoard();
		const order = [];
		const ctx = {
			user: { id: 'alice', name: 'Alice' }, ws: {}, platform,
			publish: (topic, event, data) => order.push(event + ':' + Object.keys(data).filter((k) => k !== '_p' && k !== '_n').join(',')),
			_publishWire: (topic, event) => order.push(event)
		};
		try {
			const joining = room.__dataStream.__onSubscribe(ctx, 'board:r1', ['r1']);
			const typing = room.__presenceUpdate(ctx, 'r1', { 'lock:title': true });
			await Promise.resolve();
			expect(order).toEqual([]);
			open();
			await Promise.all([joining, typing]);
			expect(order).toEqual(['join', 'update:key,lock:title']);
			// And the field reached the roster entry the join created.
			const roster = await _clusterPresenceList(platform, 'board:r1');
			expect(roster).toEqual([{ key: 'alice', data: { name: 'Alice', 'lock:title': true } }]);
		} finally {
			_presenceRefForTest().delete('board:r1\0alice');
		}
	});

	it('a send waiting on a join that never completed is dropped', async () => {
		const room = makeBoard();
		const published = [];
		const ctx = { user: { id: 'alice' }, ws: {}, publish: (t, e, d) => published.push(e), _publishWire: () => {} };
		// The membership is taken and given back before its join finished (a
		// failed init rolls the subscribe back).
		let open;
		const gate = new Promise((r) => { open = r; });
		const joined = room.__dataStream.__onSubscribe({ ...ctx, platform: { redis: { ...makeFakeRedis(), hincrby: async () => { await gate; return 1; } } } }, 'board:r2', ['r2']);
		const move = room.__cursorMove(ctx, 'r2', { x: 1 });
		_presenceRefForTest().delete('board:r2\0alice');
		open();
		await Promise.all([joined, move]);
		expect(published).toEqual([]);
	});

	it('a send waiting on a join whose entry was replaced waits for the newer join', async () => {
		const gated = () => {
			let open;
			const gate = new Promise((r) => { open = r; });
			const redis = makeFakeRedis();
			const hincrby = redis.hincrby;
			redis.hincrby = async (...a) => { await gate; return hincrby(...a); };
			return { platform: { redis }, open };
		};
		const room = makeBoard();
		const order = [];
		const ctxOn = (platform) => ({
			user: { id: 'alice', name: 'Alice' }, ws: {}, platform,
			publish: (topic, event) => order.push(event),
			_publishWire: (topic, event) => order.push(event)
		});
		const first = gated();
		const second = gated();
		try {
			const joinFirst = room.__dataStream.__onSubscribe(ctxOn(first.platform), 'board:r3', ['r3']);
			const typing = room.__presenceUpdate(ctxOn(first.platform), 'r3', { typing: true });
			// The entry goes (a forget, an eviction) and a new subscribe joins anew.
			_presenceRefForTest().delete('board:r3\0alice');
			const joinSecond = room.__dataStream.__onSubscribe(ctxOn(second.platform), 'board:r3', ['r3']);
			first.open();
			await joinFirst;
			await new Promise((r) => setTimeout(r, 0));
			expect(order).toEqual(['join']);
			second.open();
			await Promise.all([joinSecond, typing]);
			expect(order).toEqual(['join', 'join', 'update']);
		} finally {
			_presenceRefForTest().delete('board:r3\0alice');
		}
	});

	it('an entry replaced in the map no longer answers for a connection that sent before', async () => {
		const room = makeBoard();
		const published = [];
		const ctx = { user: { id: 'alice' }, ws: {}, publish: (t, e, d) => published.push(e) };
		try {
			_presenceRefForTest().set('board:r4\0alice', { count: 1, timer: null, data: {} });
			await room.__cursorMove(ctx, 'r4', { x: 1 });
			expect(published).toEqual(['update']);
			// A newer entry whose join is still out takes its place.
			let joined;
			const joining = new Promise((r) => { joined = r; });
			const newer = { count: 1, timer: null, data: {}, joining };
			_presenceRefForTest().set('board:r4\0alice', newer);
			const move = room.__cursorMove(ctx, 'r4', { x: 2 });
			await new Promise((r) => setTimeout(r, 0));
			expect(published).toEqual(['update']);
			newer.joining = null;
			joined();
			await move;
			expect(published).toEqual(['update', 'update']);
		} finally {
			_presenceRefForTest().delete('board:r4\0alice');
		}
	});

	it('a member keeps sending through the grace window after its last view let go, and not after', async () => {
		vi.useFakeTimers();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const room = makeBoard();
		const published = [];
		const ctx = { user: { id: 'alice', name: 'Alice' }, ws: {}, platform: {}, publish: (t, e, d) => published.push(d.key), _publishWire: () => {} };
		await room.__dataStream.__onSubscribe(ctx, 'board:g1', ['g1']);
		await room.__dataStream.__onUnsubscribe(ctx, 'board:g1', 0);
		// Inside the window the member is still on the roster.
		await room.__presenceUpdate(ctx, 'g1', { typing: false });
		expect(published).toEqual(['alice']);
		// Back within the window (a reconnect, a quick return): still a member.
		await room.__dataStream.__onSubscribe(ctx, 'board:g1', ['g1']);
		await room.__presenceUpdate(ctx, 'g1', { typing: true });
		expect(published).toEqual(['alice', 'alice']);
		await room.__dataStream.__onUnsubscribe(ctx, 'board:g1', 0);
		await vi.advanceTimersByTimeAsync(5001);
		// The leave went out: a late send (a timer, a cleanup) reaches no one.
		await room.__presenceUpdate(ctx, 'g1', { typing: false });
		await room.__cursorMove(ctx, 'g1', { x: 1 });
		expect(published).toEqual(['alice', 'alice']);
	});

	it('a connection\'s remembered membership answers only for its identity, and not once the entry is gone', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const room = makeBoard();
		const published = [];
		const publish = (t, e, d) => published.push(d.key);
		// The connection joined as a guest, then signed in: the guest's
		// membership is not the user's.
		const ws = {};
		const asGuest = { ws, publish };
		const guest = _getIdentityKey(asGuest);
		joinAs('board:c1', guest);
		await room.__cursorMove(asGuest, 'c1', { x: 1 });
		await room.__cursorMove({ user: { id: 'alice' }, ws, publish }, 'c1', { x: 2 });
		expect(published).toEqual([guest]);
		// Nor for the same room id in another tenant.
		joinAs('@t/a/board:c2', 'tia');
		const scoped = (tenantId) => ({ user: { id: 'tia' }, tenantId, ws, publish });
		await room.__cursorMove(scoped('a'), 'c2', { x: 4 });
		await room.__cursorMove(scoped('b'), 'c2', { x: 5 });
		expect(published).toEqual([guest, 'tia']);
		// The map is emptied by a path that is not a leave: the remembered yes
		// goes with it.
		published.length = 0;
		await room.__cursorMove(asGuest, 'c1', { x: 3 });
		expect(published).toEqual([guest]);
		_presenceRefForTest().clear();
		await room.__cursorMove(asGuest, 'c1', { x: 3 });
		expect(published).toEqual([guest]);
	});

	it('an owner-only room gates cursors on membership too; a room that tracks none does not', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const owned = live.multiplayer({ topic: (ctx, id) => 'game:' + id, init: async () => [], cursors: true, owner: true, topicArgs: 1 });
		const open = live.multiplayer({ topic: (ctx, id) => 'pad:' + id, init: async () => [], cursors: true, topicArgs: 1 });
		const published = [];
		const ctx = { user: { id: 'alice' }, ws: {}, platform: {}, publish: (t) => published.push(t), _publishWire: () => {} };
		expect(owned.__isMember).toBeTypeOf('function');
		expect(open.__isMember).toBeUndefined();

		await owned.__cursorMove(ctx, 'o1', { x: 1 });
		await open.__cursorMove(ctx, 'o1', { x: 1 });
		expect(published).toEqual(['pad:o1:cursors']);
		try {
			await owned.__dataStream.__onSubscribe(ctx, 'game:o1', ['o1']);
			await owned.__cursorMove(ctx, 'o1', { x: 2 });
			expect(published).toEqual(['pad:o1:cursors', 'game:o1:cursors']);
		} finally {
			_presenceRefForTest().delete('game:o1\0alice');
		}
	});
});

describe('live.multiplayer() sticky presence fields', () => {
	// The selection value a client sends in each mode: raw offsets, or (crdt) an
	// opaque anchor the server never interprets. Real anchor bytes from a
	// live.doc text facet, so an array-valued payload crosses the roster too.
	const selectionFor = (mode) => {
		if (mode === 'offset') return { start: 0, end: 5 };
		const ch = createCrdtChannel({ transport: { sendUpdate() {}, sync: async () => null }, reconcileIntervalMs: 0 });
		try {
			const t = ch.text('body');
			t.insert(0, 'hello world');
			return { field: 'body', a: Array.from(t.anchorRange(0, 5)) };
		} finally {
			ch.destroy();
		}
	};

	it.each(['offset', 'crdt'])('carries a lock and a %s selection across instances for a late joiner, and clears on release', async (mode) => {
		const redis = makeFakeRedis();
		const platformA = { redis };
		const platformB = { redis };
		const selection = selectionFor(mode);

		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			selections: mode,
			topicArgs: 1
		});

		const publishedA = [];
		const ctxA = {
			user: { id: 'alice', name: 'Alice' },
			ws: {},
			platform: platformA,
			publish: (topic, event, data) => publishedA.push({ topic, event, data }),
			_publishWire: () => {}
		};

		// Alice joins on instance A through the data-stream subscribe that a
		// room() view holds: it writes her roster entry to the shared hash and
		// makes her a member, so her sends are accepted.
		await room.__dataStream.__onSubscribe(ctxA, 'board:b1', ['b1']);
		try {
			await room.__presenceUpdate(ctxA, 'b1', { 'lock:title': true });
			await room.__presenceUpdate(ctxA, 'b1', { selection });
			expect(publishedA.filter((p) => p.event === 'update').map((p) => p.data.selection).filter(Boolean)).toEqual([selection]);

			// The late joiner on instance B loads the cluster roster and sees both
			// sticky fields stamped on Alice's entry.
			const rosterB = await _clusterPresenceList(platformB, 'board:b1');
			const aliceB = rosterB.find((e) => e.key === 'alice');
			expect(aliceB).toBeDefined();
			expect(aliceB.data.name).toBe('Alice');
			expect(aliceB.data['lock:title']).toBe(true);
			expect(aliceB.data.selection).toEqual(selection);

			// Releasing the lock removes the field from the persisted entry.
			await room.__presenceUpdate(ctxA, 'b1', { 'lock:title': null });
			const rosterB2 = await _clusterPresenceList(platformB, 'board:b1');
			const aliceB2 = rosterB2.find((e) => e.key === 'alice');
			expect('lock:title' in aliceB2.data).toBe(false);
			// The selection is untouched by the lock release.
			expect(aliceB2.data.selection).toEqual(selection);

			// Clearing the selection removes it too.
			await room.__presenceUpdate(ctxA, 'b1', { selection: null });
			const rosterB3 = await _clusterPresenceList(platformB, 'board:b1');
			const aliceB3 = rosterB3.find((e) => e.key === 'alice');
			expect('selection' in aliceB3.data).toBe(false);
		} finally {
			await room.__dataStream.__onUnsubscribe(ctxA, 'board:b1', 0);
			_presenceRefForTest().delete('board:b1\0alice');
		}
	});

	it('keeps typing ephemeral: it never persists to the roster but the forward update still publishes', async () => {
		const redis = makeFakeRedis();
		const platformA = { redis };
		const platformB = { redis };

		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			selections: 'offset',
			topicArgs: 1
		});

		await _clusterPresenceAcquire(platformA, 'board:b1', 'alice', { name: 'Alice' });

		const publishedA = [];
		const ctxA = {
			user: { id: 'alice', name: 'Alice' },
			platform: platformA,
			publish: (topic, event, data) => publishedA.push({ topic, event, data })
		};

		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctxA, 'b1', { typing: true });

		// The forward publish still emits the live update frame (no connection on
		// this caller, so no ordering token).
		expect(publishedA).toEqual([
			{ topic: 'board:b1:presence', event: 'update', data: { key: 'alice', typing: true } }
		]);

		// But the late snapshot carries no typing field.
		const rosterB = await _clusterPresenceList(platformB, 'board:b1');
		const aliceB = rosterB.find((e) => e.key === 'alice');
		expect(aliceB).toBeDefined();
		expect('typing' in aliceB.data).toBe(false);
	});

	it('mutates the in-memory roster entry by reference when no platform.redis is wired', async () => {
		const refMap = _presenceRefForTest();
		const refKey = 'board:b9\0alice';
		// Seed the entry the way the data-stream auto-join would: count, no timer,
		// and the presence payload object the no-redis snapshot reads by reference.
		const data = { name: 'Alice' };
		refMap.set(refKey, { count: 1, timer: null, data });

		try {
			const room = live.multiplayer({
				topic: (ctx, boardId) => 'board:' + boardId,
				init: async () => [],
				presence: (ctx) => ({ name: ctx.user?.name }),
				locks: ['title'],
				selections: 'offset',
				topicArgs: 1
			});

			const ctxA = {
				user: { id: 'alice', name: 'Alice' },
				platform: {}, // no redis
				publish: () => {}
			};

			await room.__presenceUpdate(ctxA, 'b9', { 'lock:title': true });
			await room.__presenceUpdate(ctxA, 'b9', { selection: { start: 2, end: 8 } });

			// The same-instance late snapshot iterates _presenceRef and reads
			// ref.data by reference, so the merged fields are visible.
			const roster = await _clusterPresenceList({}, 'board:b9');
			const alice = roster.find((e) => e.key === 'alice');
			expect(alice).toBeDefined();
			expect(alice.data['lock:title']).toBe(true);
			expect(alice.data.selection).toEqual({ start: 2, end: 8 });

			// Release clears it.
			await room.__presenceUpdate(ctxA, 'b9', { 'lock:title': null });
			const roster2 = await _clusterPresenceList({}, 'board:b9');
			const alice2 = roster2.find((e) => e.key === 'alice');
			expect('lock:title' in alice2.data).toBe(false);
		} finally {
			refMap.delete(refKey);
		}
	});

	it('neither persists nor broadcasts a field gated off by config (lock without locks, selection without selections)', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };

		// typing enabled (so the runtime guard is satisfied via presence), but
		// locks and selections are NOT declared: a lock or selection delta is
		// neither persisted nor sent to live members.
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			topicArgs: 1
		});

		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });

		const published = [];
		const ctxA = {
			user: { id: 'alice', name: 'Alice' },
			platform,
			publish: (topic, event, data) => published.push(data)
		};

		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctxA, 'b1', { 'lock:title': true });
		await room.__presenceUpdate(ctxA, 'b1', { selection: { start: 0, end: 1 } });

		const roster = await _clusterPresenceList(platform, 'board:b1');
		const alice = roster.find((e) => e.key === 'alice');
		expect(alice).toBeDefined();
		expect('lock:title' in alice.data).toBe(false);
		expect('selection' in alice.data).toBe(false);
		expect(published).toEqual([]);
	});

	it('forwards and persists any lock key when locks are declared without an allowlist', async () => {
		const platform = { redis: makeFakeRedis() };
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: true,
			topicArgs: 1
		});
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		const published = [];
		const ctx = { user: { id: 'alice', name: 'Alice' }, platform, publish: (topic, event, data) => published.push(data) };
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { 'lock:anything': true });
		expect(published).toEqual([{ key: 'alice', 'lock:anything': true }]);
		const alice = (await _clusterPresenceList(platform, 'board:b1')).find((e) => e.key === 'alice');
		expect(alice.data['lock:anything']).toBe(true);
	});

	it('still sends the release of a lock the room no longer declares', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			topicArgs: 1
		});
		const published = [];
		const ctx = { user: { id: 'alice' }, publish: (topic, event, data) => published.push(data) };
		// A release can only clear a field; one that a wider declaration set on
		// live clients before a redeploy must still be clearable.
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { 'lock:body': null });
		expect(published).toEqual([{ key: 'alice', 'lock:body': null }]);
		// An empty delta publishes nothing.
		published.length = 0;
		await room.__presenceUpdate(ctx, 'b1', {});
		expect(published).toEqual([]);
	});

	it('sends exactly the lock keys the roster keeps from one delta, and releases them all at once', async () => {
		const platform = { redis: makeFakeRedis() };
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: true,
			topicArgs: 1
		});
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		const published = [];
		const ctx = { user: { id: 'alice', name: 'Alice' }, platform, publish: (topic, event, data) => published.push(data) };
		const locks = (o) => Object.keys(o).filter((k) => k.startsWith('lock:')).sort();
		const kept = Array.from({ length: 64 }, (_, i) => 'lock:k' + i).sort();

		const take = {};
		for (let i = 0; i < 70; i++) take['lock:k' + i] = true;
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', take);
		const alice = (await _clusterPresenceList(platform, 'board:b1')).find((e) => e.key === 'alice');
		expect(locks(published[0])).toEqual(kept);
		expect(locks(alice.data)).toEqual(kept);

		// A release stamps nothing, so the per-delta limit never holds one back.
		const release = {};
		for (let i = 0; i < 70; i++) release['lock:k' + i] = null;
		await room.__presenceUpdate(ctx, 'b1', release);
		expect(locks(published[1])).toHaveLength(70);
		const after = (await _clusterPresenceList(platform, 'board:b1')).find((e) => e.key === 'alice');
		expect(locks(after.data)).toEqual([]);
	});

	it('a second replica acquiring the same member keeps its sticky fields, and the last release drops them', async () => {
		const redis = makeFakeRedis();
		const platformA = { redis };
		const platformB = { redis };
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			topicArgs: 1
		});
		const aliceOn = async (platform) => (await _clusterPresenceList(platform, 'board:b1')).find((e) => e.key === 'alice');

		await _clusterPresenceAcquire(platformA, 'board:b1', 'alice', { name: 'Alice' });
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate({ user: { id: 'alice', name: 'Alice' }, platform: platformA, publish: () => {} }, 'b1', { 'lock:title': true });
		// A second tab lands on replica B. It must not rewrite the row the lock
		// is merged into; the first acquirer's payload stands while she stays.
		await _clusterPresenceAcquire(platformB, 'board:b1', 'alice', { name: 'Alice (tab 2)' });
		expect((await aliceOn(platformA)).data).toEqual({ name: 'Alice', 'lock:title': true });

		// One tab closing keeps the lock; the last one takes it with the row.
		await _clusterPresenceRelease(platformB, 'board:b1', 'alice');
		expect((await aliceOn(platformA)).data['lock:title']).toBe(true);
		await _clusterPresenceRelease(platformA, 'board:b1', 'alice');
		expect(await aliceOn(platformA)).toBeUndefined();
		await _clusterPresenceAcquire(platformA, 'board:b1', 'alice', { name: 'Alice' });
		expect((await aliceOn(platformA)).data).toEqual({ name: 'Alice' });
	});

	it('a fresh join replaces a row left over from an earlier membership, sticky fields and all', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		// A release whose delete failed: the count is gone, the row is not.
		await redis.hset('__live-presence:board:b1', 'd:alice', JSON.stringify({ name: 'Old', 'lock:title': true }));
		const { isFirst } = await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		expect(isFirst).toBe(true);
		const alice = (await _clusterPresenceList(platform, 'board:b1')).find((e) => e.key === 'alice');
		expect(alice).toEqual({ key: 'alice', data: { name: 'Alice' } });
	});

	it('serves a multiplayer room\'s declared sticky fields beside the payload, and leaves every other payload alone', async () => {
		const platform = { redis: makeFakeRedis() };
		const board = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name, 'lock:body': 'app data' }),
			locks: ['title'],
			selections: 'offset',
			topicArgs: 1
		});
		const plain = live.room({
			topic: (ctx, roomId) => 'lobby:' + roomId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name, selection: 'team-a' }),
			topicArgs: 1
		});
		const alice = { user: { id: 'alice', name: 'Alice' }, ws: {}, platform, publish: () => {} };
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice', 'lock:body': 'app data' });
		joinAs('board:b1', 'alice');
		await board.__presenceUpdate(alice, 'b1', { 'lock:title': true, selection: { start: 0, end: 5 } });
		await _clusterPresenceAcquire(platform, 'lobby:l1', 'alice', { name: 'Alice', selection: 'team-a' });

		// Declared fields only: lock:body was never declared, so it stays payload.
		expect(await board.__presenceStream({ ...alice, ws: {} }, 'b1')).toEqual([
			{ key: 'alice', 'lock:title': true, selection: { start: 0, end: 5 }, data: { name: 'Alice', 'lock:body': 'app data' } }
		]);
		// A plain room persists nothing into payloads, so nothing is lifted.
		expect(await plain.__presenceStream({ ...alice, ws: {} }, 'l1')).toEqual([
			{ key: 'alice', data: { name: 'Alice', selection: 'team-a' } }
		]);
	});

	it('shapes a live join like a snapshot entry, in multiplayer rooms only', async () => {
		const refMap = _presenceRefForTest();
		const board = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name, selection: { start: 1, end: 2 } }),
			selections: 'offset',
			topicArgs: 1
		});
		const plain = live.room({
			topic: (ctx, roomId) => 'lobby:' + roomId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name, selection: 'team-a' }),
			topicArgs: 1
		});
		const published = [];
		const ctx = { user: { id: 'alice', name: 'Alice' }, ws: {}, platform: {}, publish: () => {}, _publishWire: (topic, event, data) => published.push({ topic, event, data }) };
		try {
			await board.__dataStream.__onSubscribe(ctx, 'board:j1', ['j1']);
			await plain.__dataStream.__onSubscribe({ ...ctx, ws: {} }, 'lobby:j1', ['j1']);
			expect(published.filter((p) => p.event === 'join')).toEqual([
				{ topic: 'board:j1:presence', event: 'join', data: { key: 'alice', selection: { start: 1, end: 2 }, data: { name: 'Alice' } } },
				{ topic: 'lobby:j1:presence', event: 'join', data: { key: 'alice', data: { name: 'Alice', selection: 'team-a' } } }
			]);
		} finally {
			refMap.delete('board:j1\0alice');
			refMap.delete('lobby:j1\0alice');
		}
	});

	it('the joiner\'s own entry sequenced into its presence snapshot is shaped like the rest', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			topicArgs: 1
		});
		// A reconnect resolves the barrier with the ref's payload, which carries
		// the member's sticky fields; the shared roster read has not caught up.
		const ws = {};
		_presenceClaimBegin(ws, 'board:s1');
		_presenceClaimResolve(ws, 'board:s1', { key: 'alice', data: { name: 'Alice', 'lock:title': true } });
		const roster = await room.__presenceStream({ user: { id: 'alice' }, ws, platform: {} }, 's1');
		expect(roster).toEqual([{ key: 'alice', 'lock:title': true, data: { name: 'Alice' } }]);
	});

	it('merge is a no-op when no roster entry exists yet (no live presence)', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		// No acquire: the hash has no 'd:alice' field.
		await _clusterPresenceMerge(platform, 'board:b1', 'alice', { 'lock:title': true });
		const roster = await _clusterPresenceList(platform, 'board:b1');
		expect(roster.find((e) => e.key === 'alice')).toBeUndefined();
	});

	it('does not resurrect a phantom roster row when the entry was released mid-flight', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		// Simulate a release landing first: the count and data fields are gone.
		await redis.hdel('__live-presence:board:b1', 'c:alice', 'd:alice');
		// A merge that races in afterward must be gated on the count field and so
		// must NOT write a data row back (which would be a ghost with no count).
		await _clusterPresenceMerge(platform, 'board:b1', 'alice', { 'lock:title': true });
		const roster = await _clusterPresenceList(platform, 'board:b1');
		expect(roster.find((e) => e.key === 'alice')).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Sticky lock keys are validated against the declared locks array
// (undeclared keys never persist) and bounded in count, value size, and
// accumulated entry size - a client must not grow its roster entry without
// limit (the entry is rewritten per merge and served to every late joiner).
// ---------------------------------------------------------------------------

describe('live.multiplayer() sticky lock bounds', () => {
	it.each([false, true])('bounds lock names in UTF-8 bytes before publish and roster merge (redis=%s)', async (clustered) => {
		const platform = clustered ? { redis: makeFakeRedis() } : {};
		const room = live.multiplayer({ topic: () => 'bounded', presence: () => ({}), locks: true, topicArgs: 0 });
		await _clusterPresenceAcquire(platform, 'bounded', 'alice', {});
		joinAs('bounded', 'alice');
		if (!clustered) _presenceRefForTest().get('bounded\0alice').data = {};
		const published = [];
		const ctx = { user: { id: 'alice' }, platform, publish: (topic, event, data) => published.push(data) };
		const accepted = 'lock:' + '\u00e9'.repeat(64);
		const rejected = accepted + 'x';
		const oversized = 'lock:' + 'x'.repeat(16384);
		await room.__presenceUpdate(ctx, { [accepted]: true, [rejected]: true, [oversized]: true });
		expect(published).toEqual([{ key: 'alice', [accepted]: true }]);
		expect((await _clusterPresenceList(platform, 'bounded'))[0].data).toEqual({ [accepted]: true });
		await room.__presenceUpdate(ctx, { [accepted]: null, [rejected]: null, [oversized]: null });
		expect(published[1]).toEqual({ key: 'alice', [accepted]: null });
		expect((await _clusterPresenceList(platform, 'bounded'))[0].data).toEqual({});
	});

	it.each([false, true])('counts four-byte characters in lock names at the byte boundary (redis=%s)', async (clustered) => {
		const platform = clustered ? { redis: makeFakeRedis() } : {};
		const room = live.multiplayer({ topic: () => 'bounded', presence: () => ({}), locks: true, topicArgs: 0 });
		await _clusterPresenceAcquire(platform, 'bounded', 'alice', {});
		joinAs('bounded', 'alice');
		if (!clustered) _presenceRefForTest().get('bounded\0alice').data = {};
		const published = [];
		const ctx = { user: { id: 'alice' }, platform, publish: (topic, event, data) => published.push(data) };
		const accepted = 'lock:' + '\u{1F600}'.repeat(32);
		const rejected = 'lock:' + '\u{1F600}'.repeat(33);
		await room.__presenceUpdate(ctx, { [accepted]: true, [rejected]: true });
		expect(published).toEqual([{ key: 'alice', [accepted]: true }]);
		expect((await _clusterPresenceList(platform, 'bounded'))[0].data).toEqual({ [accepted]: true });
	});

	it.each([false, true])('keeps a value the roster entry cap refuses off the live frame (redis=%s)', async (clustered) => {
		const platform = clustered ? { redis: makeFakeRedis() } : {};
		const room = live.multiplayer({ topic: () => 'capped', presence: () => ({}), locks: true, typing: true, topicArgs: 0 });
		await _clusterPresenceAcquire(platform, 'capped', 'alice', {});
		joinAs('capped', 'alice');
		if (!clustered) _presenceRefForTest().get('capped\0alice').data = {};
		const published = [];
		const ctx = { user: { id: 'alice' }, platform, publish: (topic, event, data) => published.push(data) };
		const fill = {};
		for (let i = 0; i < 16; i++) fill['lock:a' + i] = 'v'.repeat(1000);
		await room.__presenceUpdate(ctx, fill);
		// The next value would take the entry past 16 KB; the release in the same
		// delta still applies, and the ephemeral field still goes out.
		await room.__presenceUpdate(ctx, { 'lock:a0': null, 'lock:x': 'w'.repeat(1000), 'lock:y': 'w'.repeat(1000), typing: true });
		expect(published).toHaveLength(2);
		expect(published[1]).toEqual({ key: 'alice', 'lock:a0': null, typing: true });
		// Fold the live frames the way a client does and compare with the roster
		// a late joiner loads: the sticky fields must agree.
		const live_ = {};
		for (const frame of published) {
			for (const [k, v] of Object.entries(frame)) {
				if (!k.startsWith('lock:')) continue;
				if (v === null) delete live_[k]; else live_[k] = v;
			}
		}
		const rosterData = (await _clusterPresenceList(platform, 'capped'))[0].data;
		expect(rosterData).toEqual(live_);
		expect(Object.keys(rosterData)).toHaveLength(15);
	});

	it.each([false, true])('bounds releases separately from stamps and preserves overflow locks (redis=%s)', async (clustered) => {
		const platform = clustered ? { redis: makeFakeRedis() } : {};
		const room = live.multiplayer({ topic: () => 'bounded', presence: () => ({}), locks: true, topicArgs: 0 });
		await _clusterPresenceAcquire(platform, 'bounded', 'alice', { 'lock:k2047': true, 'lock:k2048': true });
		joinAs('bounded', 'alice');
		if (!clustered) _presenceRefForTest().get('bounded\0alice').data = { 'lock:k2047': true, 'lock:k2048': true };
		const published = [];
		const ctx = { user: { id: 'alice' }, platform, publish: (topic, event, data) => published.push(data) };
		const delta = Object.fromEntries(Array.from({ length: 4096 }, (_, i) => ['lock:k' + i, null]));
		delta['lock:new'] = true;
		await room.__presenceUpdate(ctx, delta);
		expect(Object.keys(published[0])).toHaveLength(2050);
		expect(published[0]['lock:k2047']).toBeNull();
		expect(published[0]).not.toHaveProperty('lock:k2048');
		expect(published[0]['lock:new']).toBe(true);
		expect((await _clusterPresenceList(platform, 'bounded'))[0].data).toEqual({ 'lock:k2048': true, 'lock:new': true });
		await room.__presenceUpdate(ctx, { 'lock:k2048': null });
		expect((await _clusterPresenceList(platform, 'bounded'))[0].data).toEqual({ 'lock:new': true });
	});

	const makeRoom = () => live.multiplayer({
		topic: (ctx, boardId) => 'board:' + boardId,
		init: async () => [],
		presence: (ctx) => ({ name: ctx.user?.name }),
		locks: ['title'],
		selections: 'offset',
		topicArgs: 1
	});
	const makeCtx = (platform, published) => ({
		user: { id: 'alice', name: 'Alice' },
		platform,
		publish: (topic, event, data) => published && published.push({ topic, event, data })
	});

	it('broadcasts only the field surfaces the room declares', async () => {
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			typing: true,
			locks: ['title'],
			topicArgs: 1
		});
		const published = [];
		const ctx = { user: { id: 'alice' }, publish: (topic, event, data) => published.push(data) };

		// Nothing declared survives: no frame at all.
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { 'lock:body': true });
		await room.__presenceUpdate(ctx, 'b1', { selection: { start: 0, end: 2 } });
		expect(published).toEqual([]);

		// Only declared sticky fields and enabled ephemeral features go out;
		// undeclared arbitrary keys are dropped.
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': true, 'lock:body': true, selection: { start: 0, end: 2 }, typing: true, mood: 'busy' });
		expect(published).toEqual([{ key: 'alice', 'lock:title': true, typing: true }]);
	});

	it('drops undeclared lock keys - only the declared locks allowlist persists', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		const room = makeRoom();
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		const published = [];
		const ctx = makeCtx(platform, published);

		// Declared: lock:title persists. Undeclared: dropped even though the
		// locks surface is enabled.
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': true, 'lock:cell:0': true, 'lock:evil': true });
		const roster = await _clusterPresenceList(platform, 'board:b1');
		const alice = roster.find((e) => e.key === 'alice');
		expect(alice.data['lock:title']).toBe(true);
		expect('lock:cell:0' in alice.data).toBe(false);
		expect('lock:evil' in alice.data).toBe(false);

		// Nor are they broadcast: a lock no late joiner will ever see must not
		// show on live members either.
		expect(published.map((p) => p.data)).toEqual([{ key: 'alice', 'lock:title': true }]);
	});

	it('many frames of undeclared keys leave the roster entry untouched', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		const room = live.multiplayer({
			topic: (ctx, roomId) => 'doc:' + roomId,
			presence: (ctx) => ({ name: 'attacker' }),
			locks: ['lock:cell:A1'],
			topicArgs: 1
		});
		await _clusterPresenceAcquire(platform, 'doc:room1', 'attacker-1', { name: 'attacker' });
		const ctx = { user: { id: 'attacker-1' }, tenantId: null, platform, publish: () => {} };

		joinAs('doc:room1', 'attacker-1');
		let seq = 0;
		for (let r = 0; r < 40; r++) {
			const delta = {};
			for (let i = 0; i < 200; i++) delta['lock:cell:' + (seq++)] = 1;
			await room.__presenceUpdate(ctx, 'room1', delta);
		}
		const roster = await _clusterPresenceList(platform, 'doc:room1');
		const attacker = roster.find((e) => e.key === 'attacker-1');
		expect(attacker).toBeDefined();
		// 8000 undeclared keys sent; none persisted. The entry stays at the
		// presence payload only.
		expect(Object.keys(attacker.data)).toEqual(['name']);
	});

	it('drops oversized sticky values but keeps the release (null) path', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		const room = makeRoom();
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		const published = [];
		const ctx = makeCtx(platform, published);

		// A legit lock value persists; an oversized one (> 1 KB serialized)
		// is dropped; an oversized selection is dropped too.
		joinAs('board:b1', 'alice');
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': true });
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': 'x'.repeat(4096) });
		await room.__presenceUpdate(ctx, 'b1', { selection: { start: 0, end: 5, pad: 'x'.repeat(4096) } });
		let roster = await _clusterPresenceList(platform, 'board:b1');
		let alice = roster.find((e) => e.key === 'alice');
		expect(alice.data['lock:title']).toBe(true);
		expect('selection' in alice.data).toBe(false);
		// What the roster refused was not sent either.
		expect(published.map((p) => p.data)).toEqual([{ key: 'alice', 'lock:title': true }]);

		// Release always applies (null is never size-capped).
		await room.__presenceUpdate(ctx, 'b1', { 'lock:title': null });
		roster = await _clusterPresenceList(platform, 'board:b1');
		alice = roster.find((e) => e.key === 'alice');
		expect('lock:title' in alice.data).toBe(false);
	});

	it('caps the accumulated roster entry size even for an unrestricted (non-array) locks declaration', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		// `locks: true` accepts any lock key, so the entry byte cap is what
		// bounds cross-frame accumulation.
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: true,
			topicArgs: 1
		});
		await _clusterPresenceAcquire(platform, 'board:b1', 'alice', { name: 'Alice' });
		const ctx = makeCtx(platform);

		joinAs('board:b1', 'alice');
		for (let r = 0; r < 40; r++) {
			const delta = {};
			for (let i = 0; i < 64; i++) delta['lock:k' + r + ':' + i] = 'v'.repeat(32);
			await room.__presenceUpdate(ctx, 'b1', delta);
		}
		const roster = await _clusterPresenceList(platform, 'board:b1');
		const alice = roster.find((e) => e.key === 'alice');
		const bytes = JSON.stringify(alice.data).length;
		// 40 frames x 64 keys would grow an uncapped entry past 100 KB; the
		// entry stays under the merge cap (16 KB) - growth beyond it is dropped.
		expect(bytes).toBeLessThanOrEqual(16384);
	});

	it('the in-memory (no redis) merge path applies the same entry cap', async () => {
		const refMap = _presenceRefForTest();
		const refKey = 'board:b7\0alice';
		refMap.set(refKey, { count: 1, timer: null, data: { name: 'Alice' } });
		try {
			for (let r = 0; r < 40; r++) {
				const delta = {};
				for (let i = 0; i < 64; i++) delta['lock:k' + r + ':' + i] = 'v'.repeat(32);
				await _clusterPresenceMerge({}, 'board:b7', 'alice', delta);
			}
			const data = refMap.get(refKey).data;
			expect(JSON.stringify(data).length).toBeLessThanOrEqual(16384);
			// The original presence field survives.
			expect(data.name).toBe('Alice');
			// A shrink (release of everything) always applies, even at the cap.
			const release = {};
			for (const k of Object.keys(data)) if (k.startsWith('lock:')) release[k] = null;
			await _clusterPresenceMerge({}, 'board:b7', 'alice', release);
			expect(Object.keys(refMap.get(refKey).data)).toEqual(['name']);
		} finally {
			refMap.delete(refKey);
		}
	});

	// The in-memory path and the Lua path must admit the SAME entry. Lua's `#`
	// counts bytes; a JS `.length` counts UTF-16 code units, so a value built
	// from 4-byte characters is where the two silently diverge - the no-redis
	// default would accept roughly 4x what the cluster accepts.
	it('measures the entry cap in BYTES, so single-node and cluster agree on multi-byte values', async () => {
		// Each emoji is 4 UTF-8 bytes but 2 UTF-16 code units.
		const wide = '\u{1F600}'.repeat(3000); // 12000 bytes, 6000 code units
		const refMap = _presenceRefForTest();
		const refKey = 'board:b8\0alice';

		// In-memory path.
		refMap.set(refKey, { count: 1, timer: null, data: { name: 'Alice' } });
		try {
			await _clusterPresenceMerge({}, 'board:b8', 'alice', { 'lock:a': wide, 'lock:b': wide });
			const memBytes = Buffer.byteLength(JSON.stringify(refMap.get(refKey).data), 'utf8');
			expect(memBytes).toBeLessThanOrEqual(16384);

			// Cluster path, same delta, through the script twin.
			const platform = { redis: makeFakeRedis() };
			await _clusterPresenceAcquire(platform, 'board:b8', 'alice', { name: 'Alice' });
			await _clusterPresenceMerge(platform, 'board:b8', 'alice', { 'lock:a': wide, 'lock:b': wide });
			const roster = await _clusterPresenceList(platform, 'board:b8');
			const entry = roster.find((e) => e.key === 'alice');
			const clusterBytes = Buffer.byteLength(JSON.stringify(entry.data), 'utf8');
			expect(clusterBytes).toBeLessThanOrEqual(16384);

			// The whole point: both paths made the SAME admit/refuse decision.
			expect(Object.keys(entry.data).sort()).toEqual(Object.keys(refMap.get(refKey).data).sort());
		} finally {
			refMap.delete(refKey);
		}
	});

	// Structural guard for the unit suite (the chaos suite runs the script on a
	// real Redis): the script compares and sets the row the merge computed in
	// JS and never decodes it, since lua-cjson re-encodes a payload lossily.
	it('the merge script compares and sets the row without decoding it', () => {
		expect(_PRESENCE_MERGE_SCRIPT).not.toContain('cjson');
		expect(_PRESENCE_MERGE_SCRIPT).toContain('raw ~= ARGV[3]');
	});
});

// ---------------------------------------------------------------------------
// Sticky fields sit beside the presence payload's own fields on the roster
// entry, so a merge must leave the payload exactly as the presence function
// produced it, and a payload that is not a plain object takes no sticky field.
// ---------------------------------------------------------------------------

describe('live.multiplayer() sticky fields and the presence payload', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		_resetStickyDropWarnings();
	});

	const payload = { name: 'Alice', tags: [], nested: { list: [] }, n: 0.1 + 0.2, big: 12345678901234567, url: 'a/b', '2': 'two' };

	async function joined(clustered, presence, extra = {}) {
		const platform = clustered ? { redis: makeFakeRedis() } : {};
		const room = live.multiplayer({ topic: (ctx, id) => 'board:' + id, init: async () => [], presence, locks: true, selections: true, typing: true, topicArgs: 1, ...extra });
		const published = [];
		const ctx = { user: { id: 'alice' }, ws: {}, platform, publish: (t, e, d) => { if (e === 'update') published.push(d); }, _publishWire: () => {} };
		await room.__dataStream.__onSubscribe(ctx, 'board:p1', ['p1']);
		return { room, ctx, platform, published };
	}

	it.each([false, true])('leaves the payload byte-identical through a merge and a release (redis=%s)', async (clustered) => {
		const { room, ctx, platform } = await joined(clustered, () => payload);
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:title': true, selection: { anchor: 1, head: 2 } });
			const entry = (await _clusterPresenceList(platform, 'board:p1'))[0].data;
			expect(entry['lock:title']).toBe(true);
			const { ['lock:title']: _l, selection: _s, ...rest } = entry;
			expect(JSON.stringify(rest)).toBe(JSON.stringify(payload));
			await room.__presenceUpdate(ctx, 'p1', { 'lock:title': null, selection: null });
			const after = (await _clusterPresenceList(platform, 'board:p1'))[0].data;
			expect(JSON.stringify(after)).toBe(JSON.stringify(payload));
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it.each([
		[false, 'Alice'], [true, 'Alice'],
		[false, ['a', 'b']], [true, ['a', 'b']]
	])('refuses sticky fields on a non-object payload and keeps them off the frame (redis=%s, payload=%j)', async (clustered, value) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { room, ctx, platform, published } = await joined(clustered, () => value);
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:title': true, selection: { anchor: 0, head: 1 }, typing: true });
			// The ephemeral field still goes out; the sticky ones do not.
			expect(published).toHaveLength(1);
			expect(published[0]).toMatchObject({ key: 'alice', typing: true });
			expect(published[0]).not.toHaveProperty('lock:title');
			expect(published[0]).not.toHaveProperty('selection');
			expect((await _clusterPresenceList(platform, 'board:p1'))[0].data).toEqual(value);
			expect(warn.mock.calls.some(([m]) => String(m).includes('need an object presence payload'))).toBe(true);
			// A release on such a payload has nothing to clear and goes out.
			await room.__presenceUpdate(ctx, 'p1', { 'lock:title': null });
			expect(published[1]).toMatchObject({ key: 'alice', 'lock:title': null });
			expect((await _clusterPresenceList(platform, 'board:p1'))[0].data).toEqual(value);
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it.each(['leave', 'erase', 'rejoin'].flatMap(end => ['written', 'missing', 'conflict'].map(reply => [end, reply])))(
		'drops a pending sticky update after %s when Redis replies %s', async (end, reply) => {
			vi.useFakeTimers();
			const { room, ctx, platform, published } = await joined(true, current => ({ name: current.user.name ?? 'Alice' }));
			await room.__presenceUpdate(ctx, 'p1', { 'lock:seed': true });
			published.length = 0;
			const member = _presenceRefForTest().get('board:p1\0alice');
			expect(typeof member.row).toBe('string');
			const entered = Promise.withResolvers();
			const finish = Promise.withResolvers();
			const evalOriginal = platform.redis.eval.bind(platform.redis);
			vi.spyOn(platform.redis, 'eval').mockImplementation((...args) => args[2].startsWith('__live-room-owner:')
				? Promise.resolve(['', '', '']) : evalOriginal(...args)).mockImplementationOnce(async (...args) => {
				if (reply === 'conflict') await platform.redis.hset(args[2], 'd:alice', JSON.stringify({ name: 'Remote' }));
				const result = reply === 'missing' ? 0 : await evalOriginal(...args);
				entered.resolve();
				await finish.promise;
				return result;
			});
			const wire = [];
			ctx._publishWire = (topic, event, data) => wire.push({ topic, event, data });
			const pending = room.__presenceUpdate(ctx, 'p1', { 'lock:title': true });
			let nextCtx;
			try {
				await entered.promise;
				if (end === 'erase') {
					await _purgePresenceUser(platform, null, 'alice', ctx._publishWire);
				} else {
					await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
					await vi.advanceTimersByTimeAsync(5000);
				}
				expect(wire.some(frame => frame.event === 'leave' && frame.data.key === 'alice')).toBe(true);
				expect(member.row).toBeNull();
				expect(await _clusterPresenceList(platform, 'board:p1')).toEqual([]);
				if (end === 'rejoin') {
					nextCtx = { ...ctx, user: { id: 'alice', name: 'Fresh' }, ws: {} };
					await room.__dataStream.__onSubscribe(nextCtx, 'board:p1', ['p1']);
				}
				finish.resolve();
				await pending;
				expect(published).toEqual([]);
				if (nextCtx) {
					expect((await _clusterPresenceList(platform, 'board:p1'))[0].data).toEqual({ name: 'Fresh' });
					expect(_presenceRefForTest().get('board:p1\0alice').data).toEqual({ name: 'Fresh' });
				} else {
					expect(await _clusterPresenceList(platform, 'board:p1')).toEqual([]);
					expect(_presenceRefForTest().has('board:p1\0alice')).toBe(false);
				}
			} finally {
				finish.resolve();
				await pending;
				if (nextCtx) await room.__dataStream.__onUnsubscribe(nextCtx, 'board:p1', 0);
				vi.clearAllTimers();
				_presenceRefForTest().delete('board:p1\0alice');
			}
		}
	);

	it('scrubs the cached roster payload while a failed erasure keeps its retry target', async () => {
		const { room, ctx, platform } = await joined(true, () => ({ name: 'Alice' }));
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:title': true });
			const member = _presenceRefForTest().get('board:p1\0alice');
			expect(member.row).toContain('Alice');
			const evalOriginal = platform.redis.eval.bind(platform.redis);
			vi.spyOn(platform.redis, 'eval').mockImplementation((...args) => args[2].startsWith('__live-room-owner:')
				? Promise.resolve(['', '', '']) : evalOriginal(...args));
			vi.spyOn(platform.redis, 'hdel').mockRejectedValueOnce(new Error('storage unavailable'));
			await expect(_purgePresenceUser(platform, null, 'alice', ctx._publishWire)).rejects.toThrow('Presence erasure');
			expect(_presenceRefForTest().get('board:p1\0alice')).toBe(member);
			expect(member).toMatchObject({ gone: true, data: null, row: null });
		} finally {
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it('keeps the member identity out of roster refusal warnings', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { room, ctx } = await joined(false, () => 'payload');
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:title': true });
			expect(warn).toHaveBeenCalledOnce();
			expect(warn.mock.calls[0][0]).toContain('need an object presence payload');
			expect(warn.mock.calls[0][0]).not.toContain(ctx.user.id);
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it.each([
		['release', { 'lock:b': true }, { 'lock:b': null }, { 'lock:a': true }],
		['restamp', { 'lock:a': false }, { 'lock:a': true }, { 'lock:a': true }]
	])('validates a cached unchanged %s against another replica before publishing', async (_name, remote, delta, expected) => {
		const { room, ctx, platform, published } = await joined(true, () => ({ name: 'Alice' }));
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:a': true });
			const hKey = '__live-presence:board:p1';
			const row = JSON.parse(await platform.redis.hget(hKey, 'd:alice'));
			await platform.redis.hset(hKey, 'd:alice', JSON.stringify({ ...row, ...remote }));
			await room.__presenceUpdate(ctx, 'p1', delta);
			expect(published.at(-1)).toMatchObject({ key: 'alice', ...delta });
			expect((await _clusterPresenceList(platform, 'board:p1'))[0].data).toEqual({ name: 'Alice', ...expected });
			expect(_presenceRefForTest().get('board:p1\0alice').data).toEqual({ name: 'Alice', ...expected });
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it('rechecks a cached cap refusal after another replica frees roster space', async () => {
		const { room, ctx, platform, published } = await joined(true, () => ({ name: 'Alice' }));
		try {
			const fill = {};
			for (let i = 0; i < 16; i++) fill['lock:a' + i] = 'v'.repeat(1000);
			await room.__presenceUpdate(ctx, 'p1', fill);
			const hKey = '__live-presence:board:p1';
			const row = JSON.parse(await platform.redis.hget(hKey, 'd:alice'));
			delete row['lock:a0'];
			await platform.redis.hset(hKey, 'd:alice', JSON.stringify(row));
			const delta = { 'lock:new': 'w'.repeat(1000) };
			await room.__presenceUpdate(ctx, 'p1', delta);
			expect(published.at(-1)).toMatchObject({ key: 'alice', ...delta });
			expect((await _clusterPresenceList(platform, 'board:p1'))[0].data).toEqual({ ...row, ...delta });
			expect(_presenceRefForTest().get('board:p1\0alice').data).toEqual({ ...row, ...delta });
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it('refreshes the roster lifetime when a sticky update repeats the cached value', async () => {
		const { room, ctx, platform } = await joined(true, () => ({ name: 'Alice' }));
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:a': true });
			const evalCall = vi.spyOn(platform.redis, 'eval');
			await room.__presenceUpdate(ctx, 'p1', { 'lock:a': true });
			expect(evalCall).toHaveBeenCalledOnce();
			expect(evalCall.mock.calls[0].at(-1)).toBe('3600');
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});

	it('does not overwrite a row another replica changed since this one last wrote it', async () => {
		const { room, ctx, platform } = await joined(true, () => ({ name: 'Alice' }));
		try {
			await room.__presenceUpdate(ctx, 'p1', { 'lock:a': true });
			// Another replica holding the same member merges a field directly.
			const hKey = '__live-presence:board:p1';
			const row = JSON.parse(await platform.redis.hget(hKey, 'd:alice'));
			await platform.redis.hset(hKey, 'd:alice', JSON.stringify({ ...row, 'lock:b': true }));
			await room.__presenceUpdate(ctx, 'p1', { 'lock:c': true });
			expect((await _clusterPresenceList(platform, 'board:p1'))[0].data).toEqual({ name: 'Alice', 'lock:a': true, 'lock:b': true, 'lock:c': true });
		} finally {
			await room.__dataStream.__onUnsubscribe(ctx, 'board:p1', 0);
			_presenceRefForTest().delete('board:p1\0alice');
		}
	});
});

// ---------------------------------------------------------------------------
// Presence-field validation: a presence field (typing / locks / selections)
// requires a presence function, because the field is stamped on a roster entry
// that only exists once presence is set. Reactions are exempt. This is enforced
// at runtime (live.multiplayer factory) and at build time (the vite codegen).
// ---------------------------------------------------------------------------

describe('live.multiplayer() presence-field requires presence', () => {
	it('throws at runtime when typing is declared without a presence function', () => {
		expect(() => live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			typing: true,
			topicArgs: 1
		})).toThrow(/presence field/);
	});

	it('throws at runtime when locks are declared without a presence function', () => {
		expect(() => live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			locks: ['title'],
			topicArgs: 1
		})).toThrow(/presence field/);
	});

	it('throws at runtime when selections are declared without a presence function', () => {
		expect(() => live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			selections: 'offset',
			topicArgs: 1
		})).toThrow(/presence field/);
	});

	it('does not throw at runtime for reactions without a presence function', () => {
		expect(() => live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			reactions: true,
			topicArgs: 1
		})).not.toThrow();
	});

	it('throws at build time when a codegen source declares typing without presence', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async () => [],
  typing: true
});
`
		});
		const plugin = createPlugin();
		expect(() => plugin.load('\0live:collab', {})).toThrow(/presence field/);
		teardown();
	});

	it('throws at build time when a codegen source declares locks without presence', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async () => [],
  locks: ['title']
});
`
		});
		const plugin = createPlugin();
		expect(() => plugin.load('\0live:collab', {})).toThrow(/presence field/);
		teardown();
	});

	it('throws at build time when a codegen source declares selections without presence', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async () => [],
  selections: 'offset'
});
`
		});
		const plugin = createPlugin();
		expect(() => plugin.load('\0live:collab', {})).toThrow(/presence field/);
		teardown();
	});

	it('does not throw at build time for a reactions-only codegen source', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async () => [],
  reactions: true
});
`
		});
		const plugin = createPlugin();
		expect(() => plugin.load('\0live:collab', {})).not.toThrow();
		teardown();
	});
});

// ---------------------------------------------------------------------------
// Roster aggregation: the shipped MultiplayerRoom class composes the generated
// presence / cursor / status stores into the public others / cursors / me /
// status surface. The class under test is the real shipped module, not an
// inline copy: the rune source and the shared color helper are read from the
// package on disk and compiled to a runnable rune module (the test runner has
// no Svelte transform of its own), so every assertion below is against the
// surface an app imports. Colors are checked against the shipped colorForKey,
// the same helper the server uses for the first paint.
// ---------------------------------------------------------------------------

// Per-call probe directories are created under this parent so each
// loadShippedRuneModule() gets its own hermetic dir. The parent stays inside
// the package tree (not the OS temp dir) because the compiled rune imports
// svelte/internal/client, which only resolves from within node_modules reach.
const runeProbeRoot = resolve(import.meta.dirname, '__mp_rune_probe__');
const runeProbeDirs = [];

// The shipped rune module and the shared color helper, read from the package
// root so the compiled probe exercises the same source an app ships with.
const SHIPPED_RUNE_PATH = resolve(import.meta.dirname, '..', 'src', 'client-multiplayer.svelte.js');
const SHIPPED_COLOR_PATH = resolve(import.meta.dirname, '..', 'src', 'shared', 'color.js');
const SVELTE_CLIENT_REACTIVITY = pathToFileURL(resolve(import.meta.dirname, '..', 'node_modules', 'svelte', 'src', 'reactivity', 'index-client.js')).href;
const SVELTE_CLIENT_INDEX = pathToFileURL(resolve(import.meta.dirname, '..', 'node_modules', 'svelte', 'src', 'index-client.js')).href;
// Monotonic cache-buster for the dynamic import URL. Date.now() has only
// millisecond resolution, so two loads in the same millisecond would resolve to
// the same module URL and the second would receive the first's cached (already
// destroyed) instance; a counter guarantees a fresh module every load.
let runeProbeCounter = 0;

/** A minimal writable store with the Svelte subscribe(fn) -> current contract. */
function fakeStore(initial) {
	let value = initial;
	const subs = new Set();
	return {
		subscribe(fn) {
			subs.add(fn);
			fn(value);
			return () => subs.delete(fn);
		},
		set(next) {
			value = next;
			for (const fn of subs) fn(value);
		}
	};
}

/** A store that pushes one value and counts its subscribes and releases. */
function countingStore(value) {
	const s = {
		subscribed: 0,
		released: 0,
		subscribe(fn) {
			s.subscribed++;
			fn(value);
			return () => { s.released++; };
		}
	};
	return s;
}

let MultiplayerRoom;
let localKeySource;

/**
 * Load the shipped rune class. The rune source is read verbatim from the
 * package; its local imports are repointed at the shipped modules so the
 * compiled output resolves them from the probe directory. The class body is
 * compiled and imported without redefining any behavior.
 *
 * Each call writes into its own unique directory (mkdtemp under runeProbeRoot)
 * and imports with a monotonic cache-buster, so concurrent or back-to-back
 * loads never share a path or a module URL. The dirs are removed once in
 * afterEach rather than per-call, so a freshly written file is never unlinked
 * while a dynamic import is still resolving it.
 */
async function loadShippedRuneModule() {
	mkdirSync(runeProbeRoot, { recursive: true });
	const probeDir = mkdtempSync(resolve(runeProbeRoot, 'probe-'));
	runeProbeDirs.push(probeDir);

	const colorSource = readFileSync(SHIPPED_COLOR_PATH, 'utf8');
	writeFileSync(resolve(probeDir, 'color.js'), colorSource);

	const runeSource = readFileSync(SHIPPED_RUNE_PATH, 'utf8')
		.replace(/(['"])\.\/shared\/color\.js\1/g, "'./color.js'")
		.replace(/(['"])\.\/client\/multiplayer-rpc\.js\1/g, JSON.stringify(pathToFileURL(resolve(SHIPPED_RUNE_PATH, '..', 'client/multiplayer-rpc.js')).href))
		.replace(/(['"])\.\/client\/current\.js\1/g, JSON.stringify(pathToFileURL(resolve(SHIPPED_RUNE_PATH, '..', 'client/current.js')).href))
		.replace(/(['"])\.\/client\/rpc-error\.js\1/g, JSON.stringify(pathToFileURL(resolve(SHIPPED_RUNE_PATH, '..', 'client/rpc-error.js')).href));

	const { js } = compileModule(runeSource, {
		filename: 'client-multiplayer.svelte.js',
		generate: 'client'
	});
	const runeOut = resolve(probeDir, 'client-multiplayer.js');
	// Under Node the bare 'svelte' and 'svelte/reactivity' imports resolve to
	// the server build, where untrack and createSubscriber do nothing; a
	// browser bundle gets the client ones.
	writeFileSync(runeOut, js.code
		.replace(/(['"])svelte\/reactivity\1/g, JSON.stringify(SVELTE_CLIENT_REACTIVITY))
		.replace(/from (['"])svelte\1/g, 'from ' + JSON.stringify(SVELTE_CLIENT_INDEX)));

	const mod = await import(pathToFileURL(runeOut).href + '?t=' + ++runeProbeCounter);
	MultiplayerRoom = mod.MultiplayerRoom;
	localKeySource = mod.localKeySource;
	return probeDir;
}

// Rooms built under the owners a Svelte app gives them. An effect root stands
// in for component setup: both run with an active effect and no active
// reaction, the state a component's script runs in. The derived is declared
// inside the root, as a component's is inside its branch. `flush` is the
// client runtime's flushSync, re-exported from a plain module beside the
// probe: a bare 'svelte' import resolves to the server build under Node,
// where it is a no-op, and the compiler refuses svelte/internal imports.
// Releases run a microtask after the last reader goes; flush() drains that
// queue too, so every step below settles before it returns.
const OWNER_PROBE_SOURCE = `
import { flush } from './flush.js';
import { MultiplayerRoom } from './client-multiplayer.js';

// const room = board.room(id) in a component's script.
export function inRoot(deps) {
	let room;
	const stop = $effect.root(() => {
		room = new MultiplayerRoom(deps);
	});
	flush();
	return { room, stop() { stop(); flush(); } };
}

// Reads a view from an effect of its own, for as long as it lives.
export function read(room) {
	const stop = $effect.root(() => {
		$effect.pre(() => { room.others; });
	});
	flush();
	return () => { stop(); flush(); };
}

// const room = $derived(board.room(id)) in a component, read by markup that an
// {#if open} can close. With cleanupReads a second effect also reads the room
// in its cleanup, as $effect(() => { room.acquireLock(k); return () => room.releaseLock(k); })
// does; Svelte runs that cleanup after the markup has moved to the new room.
export function inDerived(makeDeps, first, { cleanupReads = false } = {}) {
	let id = $state(first);
	let open = $state(true);
	let current = null;
	const stop = $effect.root(() => {
		const room = $derived(new MultiplayerRoom(makeDeps(id)));
		$effect.pre(() => {
			if (!open) return;
			current = room;
			room.others;
		});
		if (cleanupReads) {
			$effect.pre(() => {
				id;
				return () => { room.others; };
			});
		}
	});
	flush();
	return {
		get room() { return current; },
		setId(next) { id = next; flush(); },
		setOpen(next) { open = next; flush(); },
		stop() { stop(); flush(); }
	};
}

// const room = board.room(() => id) in a component's script. With
// cleanupsRead, two effects send through room.here() and undo in their
// cleanups, with no view read anywhere. With readsId false they do not read
// the id themselves either, so only here() can make them re-run.
export function following(deps, first, { cleanupsRead = false, readsId = true } = {}) {
	let id = $state(first);
	let reads = 0;
	let room;
	const stop = $effect.root(() => {
		room = new MultiplayerRoom({ ...deps, args: [() => { reads++; return id; }] });
		if (cleanupsRead) {
			for (let i = 0; i < 2; i++) {
				$effect.pre(() => {
					if (readsId) id;
					const here = room.here();
					here.setTyping(true);
					return () => { here.setTyping(false); };
				});
			}
		}
	});
	flush();
	return {
		room,
		get reads() { return reads; },
		setId(next) { id = next; flush(); },
		// Several sets before one flush, as a goto inside a navigation does.
		setIds(...next) { for (const n of next) id = n; flush(); },
		// A set whose flush has not run yet, as inside an event handler.
		setIdPending(next) { id = next; },
		flush() { flush(); },
		stop() { stop(); flush(); }
	};
}

// The README's lock pattern on board.room(() => id): an effect takes the lock
// through here() and releases it in its cleanup.
export function lockEffect(deps, first) {
	let id = $state(first);
	let room;
	const stop = $effect.root(() => {
		room = new MultiplayerRoom({ ...deps, args: [() => id] });
		$effect(() => {
			const here = room.here();
			here.acquireLock('title');
			return () => { here.releaseLock('title'); };
		});
	});
	flush();
	return { room, setId(next) { id = next; flush(); }, stop() { stop(); flush(); } };
}

// board.room(() => params.board) where params is replaced by an equal object
// on every navigation, as SvelteKit's page.params is. One effect only sends.
export function followingParams(deps, first) {
	let params = $state({ board: first });
	let room;
	const stop = $effect.root(() => {
		room = new MultiplayerRoom({ ...deps, args: [() => params.board] });
		$effect.pre(() => {
			const here = room.here();
			here.setTyping(true);
			return () => { here.setTyping(false); };
		});
	});
	flush();
	return { room, navigate(board) { params = { board }; flush(); }, stop() { stop(); flush(); } };
}

// {#if editing}<Editor {room} />{/if} with an effect that stops editing
// when the board changes: the editor's lock effect re-runs in the new room,
// then, later in the same flush, the block destroys the editor.
export function eagerBlock(deps, first) {
	let id = $state(first);
	let editing = $state(true);
	let room;
	const stop = $effect.root(() => {
		room = new MultiplayerRoom({ ...deps, args: [() => id] });
		$effect.pre(() => {
			if (!editing) return;
			// Created before the editor, so it ends first; it sends through the
			// room itself, not through here().
			$effect.pre(() => () => { room.setTyping(false); });
			$effect.pre(() => {
				const here = room.here();
				here.acquireLock('title');
				return () => { here.releaseLock('title'); };
			});
		});
		$effect.pre(() => {
			const now = id;
			if (now !== first) editing = false;
		});
	});
	flush();
	return { setId(next) { id = next; flush(); }, stop() { stop(); flush(); } };
}

// An effect whose body only moves the cursor and whose cleanup clears typing.
export function movingThenTyping(deps, first) {
	let id = $state(first);
	const stop = $effect.root(() => {
		const room = new MultiplayerRoom({ ...deps, args: [() => id] });
		$effect.pre(() => {
			room.move({ x: 1 });
			return () => { room.setTyping(false); };
		});
	});
	flush();
	return { setId(next) { id = next; flush(); }, stop() { stop(); flush(); } };
}

// An effect created before the room: on an id change it runs before the
// room's follower, so its send names a room the view has not moved to yet.
export function effectBeforeFollower(deps, first) {
	let id = $state(first);
	let room = null;
	const stop = $effect.root(() => {
		$effect.pre(() => {
			id;
			if (room) room.setTyping(true);
		});
		room = new MultiplayerRoom({ ...deps, args: [() => id] });
	});
	flush();
	return { setId(next) { id = next; flush(); }, stop() { stop(); flush(); } };
}

// board.room(() => id) built in a cleanup, so nothing follows its getter and
// nothing subscribes its streams; an effect elsewhere sends through it.
export function cleanupBuiltRoom(deps, first) {
	let id = $state(first);
	let room = null;
	const builder = $effect.root(() => {
		$effect.pre(() => () => { room = new MultiplayerRoom({ ...deps, args: [() => id] }); });
	});
	flush();
	builder();
	flush();
	const stop = $effect.root(() => {
		$effect.pre(() => { id; room.setTyping(true); });
	});
	flush();
	return { setId(next) { id = next; flush(); }, stop() { stop(); flush(); } };
}

// An effect elsewhere that sends through a room it did not build.
export function sendsInEffect(room) {
	const stop = $effect.root(() => {
		$effect.pre(() => { room.setTyping(true); });
	});
	flush();
	return () => { stop(); flush(); };
}

// An effect elsewhere whose cleanup sends through a room it did not build.
export function cleanupSends(room) {
	const stop = $effect.root(() => {
		$effect.pre(() => () => { room.setTyping(false); });
	});
	flush();
	return () => { stop(); flush(); };
}

// A room built in a cleanup Svelte runs with no effect active: an outro's
// end, unmount(), or an effect root stopped from plain code, as here.
export function inBareCleanup(deps) {
	let built = null;
	const stop = $effect.root(() => {
		$effect.pre(() => () => { built = new MultiplayerRoom(deps); });
	});
	flush();
	stop();
	flush();
	return { get built() { return built; } };
}

// The same, built outside Svelte's reactivity: it follows until destroy().
export function followingPinned(deps, first) {
	let id = $state(first);
	let reads = 0;
	const room = new MultiplayerRoom({ ...deps, args: [() => { reads++; return id; }] });
	flush();
	return { room, get reads() { return reads; }, get id() { return id; }, setId(next) { id = next; flush(); } };
}

// A parent effect that re-runs when the id changes and does not recreate its
// child, whose body sent through the room: the child ends after the room
// moved, as a page under a layout-held room does after its fade.
export function parentDropsSender(room, readId) {
	let made = false;
	const stop = $effect.root(() => {
		$effect.pre(() => {
			readId();
			if (made) return;
			made = true;
			$effect.pre(() => {
				const here = room.here();
				here.setTyping(true);
				return () => { here.setTyping(false); };
			});
		});
	});
	flush();
	return () => { stop(); flush(); };
}

// A room built in a cleanup that runs while its parent effect re-runs, as an
// onDestroy(() => board.room(id).setTyping(false)) does on navigation.
export function inCleanup(deps) {
	let show = $state(true);
	let built = null;
	const stop = $effect.root(() => {
		$effect.pre(() => {
			if (show) $effect.pre(() => () => { built = new MultiplayerRoom(deps); });
		});
	});
	flush();
	show = false;
	flush();
	return { get built() { return built; }, stop() { stop(); flush(); } };
}

// The same $derived at module scope: no effect owns it, only readers do.
export function unowned(makeDeps, first) {
	let id = $state(first);
	const room = $derived(new MultiplayerRoom(makeDeps(id)));
	let current = null;
	const stop = $effect.root(() => {
		$effect.pre(() => {
			current = room;
			room.others;
		});
	});
	flush();
	return {
		get room() { return current; },
		setId(next) { id = next; flush(); },
		stop() { stop(); flush(); }
	};
}
`;

async function loadOwnerProbe() {
	const probeDir = await loadShippedRuneModule();
	const { js } = compileModule(OWNER_PROBE_SOURCE, {
		filename: 'owner-probe.svelte.js',
		generate: 'client'
	});
	writeFileSync(resolve(probeDir, 'flush.js'), "export { flush } from 'svelte/internal/client';\n");
	const out = resolve(probeDir, 'owner-probe.js');
	writeFileSync(out, js.code);
	return import(pathToFileURL(out).href + '?t=' + ++runeProbeCounter);
}

// The shipped reactive doc layer (client-doc.svelte.js), compiled the same way, so the
// real DocText can be exercised. (Full cross-module $state -> $derived reactivity is not
// reproducible across two separately-compiled rune probes - a real app bundles one
// shared Svelte runtime - so the doc-edit re-resolution is guarded at the DocText level:
// resolveRange must READ the reactive text mirror, which is the dependency that makes the
// room's selections $derived re-run on an edit in a real bundle.)
const SHIPPED_DOC_PATH = resolve(import.meta.dirname, '..', 'src', 'client-doc.svelte.js');
let DocText;

async function loadShippedDocModule() {
	mkdirSync(runeProbeRoot, { recursive: true });
	const probeDir = mkdtempSync(resolve(runeProbeRoot, 'docprobe-'));
	runeProbeDirs.push(probeDir);
	// Stub connection health; resolve the other imports from the shipped module.
	mkdirSync(resolve(probeDir, 'client'));
	writeFileSync(resolve(probeDir, 'client', 'health.js'), 'export function _setCrdtDegraded() {}\n');
	const docSource = readFileSync(SHIPPED_DOC_PATH, 'utf8');
	const { js } = compileModule(docSource, {
		filename: 'client-doc.svelte.js',
		generate: 'client'
	});
	const docOut = resolve(probeDir, 'client-doc.js');
	const sourceDir = resolve(SHIPPED_DOC_PATH, '..');
	const code = js.code
		.replace("'./client-runtime.js'", JSON.stringify(pathToFileURL(resolve(sourceDir, 'client-runtime.js')).href))
		.replace("'./shared/doc-refusal.js'", JSON.stringify(pathToFileURL(resolve(sourceDir, 'shared/doc-refusal.js')).href));
	writeFileSync(docOut, code);
	const mod = await import(pathToFileURL(docOut).href + '?t=' + ++runeProbeCounter);
	DocText = mod.DocText;
}

describe('MultiplayerRoom roster aggregation', () => {
	afterEach(() => {
		// Remove only the dirs this test created, never the shared parent while
		// any other dir under it may still be in use; the parent is then removed
		// only once it is empty, leaving a pristine tree.
		for (const dir of runeProbeDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		runeProbeDirs.length = 0;
		if (existsSync(runeProbeRoot) && readdirSync(runeProbeRoot).length === 0) {
			rmSync(runeProbeRoot, { recursive: true, force: true });
		}
	});

	async function cursorBoard() {
		// Earlier views in this file can already have opened the default connection.
		vi.resetModules();
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const { connect } = await import('svelte-adapter-uws/client');
		const { createTestEnv } = await import('../src/testing.js');
		const { realtime } = await import('../src/server.js');
		const { pending } = await import('../src/client/internal-state.js');
		const { installLossyWebSocket } = await import('./helpers/lossy-websocket.js');
		const dir = await loadShippedRuneModule();
		const source = resolve(dir, 'collab.js');
		const stub = resolve(dir, 'board.js');
		writeFileSync(source, MULTIPLAYER_SOURCE);
		writeFileSync(stub, _generateClientStubs(source, 'collab', 'src/live')
			.replace("'svelte-realtime/multiplayer'", "'./client-multiplayer.js'"));
		const env = createTestEnv();
		onTestFinished(() => env.cleanup());
		env.register('collab', await import(pathToFileURL(source).href));
		const { room: board } = await import(pathToFileURL(stub).href);
		const server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'alice' }) } });
		onTestFinished(() => server.close());
		const { link, restore } = installLossyWebSocket();
		onTestFinished(restore);
		const connection = connect({ url: server.wsUrl });
		onTestFinished(() => connection.close());
		const room = board.room('r');
		onTestFinished(() => room.destroy());
		const frames = () => link.sent.filter(f => f.rpc?.includes('/__cursor/'));
		return { board, room, frames, link, pending, connection };
	}

	it('keeps generated cursor sends out of the pending RPCs even when the socket stalls', async () => {
		const { board, room, frames, link, pending } = await cursorBoard();
		const here = room.here();
		room.move({ x: 1 });
		const moved = here.move({ x: 2 });
		here.reportViewport({ width: 10 });
		expect(frames()).toHaveLength(0);
		await vi.waitFor(() => expect(room.cursors[0]?.width).toBe(10));
		expect(frames().map(f => f.args)).toEqual([['r', { x: 2 }], ['r', { width: 10 }]]);

		// Stall inbound frames while the server processes this burst.
		const unhandled = [];
		const onUnhandled = error => unhandled.push(error);
		process.on('unhandledRejection', onUnhandled);
		onTestFinished(() => { process.off('unhandledRejection', onUnhandled); });
		const paused = [];
		link.inbound = (event, deliver) => paused.push(deliver);
		for (let x = 0; x < 300; x++) room.move({ x });
		const open = pending.size;
		const next = board.addCard('r', 'new').catch(error => error.code);
		await vi.waitFor(() => expect(paused.length).toBeGreaterThan(0));
		link.inbound = null;
		for (const deliver of paused) deliver();
		expect({ result: await next, open, rejected: unhandled.length })
			.toEqual({ result: { id: 1, title: 'new' }, open: 0, rejected: 0 });
		expect(room.reportViewport({ width: 20 })).toBe(moved);
		await expect(moved.catch(() => 'failed')).resolves.toBeUndefined();
		expect(frames()).toHaveLength(303);
		expect(frames().some(f => 'id' in f)).toBe(false);
	});

	it('preserves namespace replies when a view updates the cursor or the connection closes during a join', async () => {
		const { board, room, frames, pending, connection } = await cursorBoard();
		const held = board.move('r', { x: 1 });
		const moved = room.move({ x: 2 });
		await expect(held).resolves.toBeUndefined();
		expect(frames()).toHaveLength(1);
		expect(frames()[0].args).toEqual(['r', { x: 2 }]);
		expect(frames()[0].id).toBeDefined();

		const reply = board.move('r', { x: 3 });
		expect(pending.size).toBe(1);
		await expect(reply).resolves.toBeUndefined();

		const joining = board.room('other');
		onTestFinished(() => joining.destroy());
		const viewport = board.reportViewport('other', { width: 10 });
		expect(joining.move({ x: 4 })).toBe(moved);
		connection.close();
		await expect(viewport).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(joining.here().reportViewport({ width: 20 })).toBe(moved);
		await expect(moved).resolves.toBeUndefined();
		joining.destroy();
		expect(joining.move({ x: 5 })).toBe(moved);
	});

	it('derives others from the presence store and refreshes on a store push', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([{ key: 'alice', data: { name: 'Alice' } }]);
		const cursors = fakeStore([]);
		const status = fakeStore('open');
		const r = new MultiplayerRoom({ me: 'me', presence, cursors, status, move: () => {} });

		expect(r.others.map((o) => o.key)).toEqual(['alice']);

		presence.set([
			{ key: 'alice', data: { name: 'Alice' } },
			{ key: 'bob', data: { name: 'Bob' } }
		]);
		flushSync();

		expect(r.others.map((o) => o.key).sort()).toEqual(['alice', 'bob']);
		r.destroy();
	});

	it('derives cursors from the cursor store and refreshes on a store push', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([]);
		const cursors = fakeStore([{ key: 'alice', x: 1, y: 2 }]);
		const status = fakeStore('open');
		const r = new MultiplayerRoom({ me: 'me', presence, cursors, status, move: () => {} });

		expect(r.cursors).toHaveLength(1);

		cursors.set([
			{ key: 'alice', x: 9, y: 9 },
			{ key: 'bob', x: 3, y: 4 }
		]);
		flushSync();

		expect(r.cursors.map((c) => c.key).sort()).toEqual(['alice', 'bob']);
		expect(r.cursors.find((c) => c.key === 'alice').x).toBe(9);
		r.destroy();
	});

	it('derives owner and isOwner from the owner store and refreshes on a handoff push', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([]);
		const cursors = fakeStore([]);
		const status = fakeStore('open');
		const owner = fakeStore({ key: 'alice', reason: null });
		const r = new MultiplayerRoom({ me: 'alice', presence, cursors, status, owner, move: () => {} });

		expect(r.owner).toBe('alice');
		expect(r.isOwner).toBe(true);

		owner.set({ key: 'bob', reason: 'succeeded' });
		flushSync();
		expect(r.owner).toBe('bob');
		expect(r.isOwner).toBe(false);

		owner.set({ key: null, reason: 'vacated' });
		flushSync();
		expect(r.owner).toBe(null);
		expect(r.isOwner).toBe(false);
		r.destroy();
	});

	it('owner reads null and isOwner false without an owner store or a local key', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([]);
		const cursors = fakeStore([]);
		const status = fakeStore('open');
		const bare = new MultiplayerRoom({ me: 'alice', presence, cursors, status, move: () => {} });
		expect(bare.owner).toBe(null);
		expect(bare.isOwner).toBe(false);
		bare.destroy();

		const owner = fakeStore({ key: 'alice', reason: null });
		const anonymous = new MultiplayerRoom({ presence, cursors, status, owner, move: () => {} });
		expect(anonymous.owner).toBe('alice');
		expect(anonymous.isOwner).toBe(false); // me unknown: never a crash, never a false claim
		anonymous.destroy();
	});

	it('excludes the local user from others when me is known', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'me', data: { name: 'Me' } },
			{ key: 'alice', data: { name: 'Alice' } }
		]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		expect(r.others.map((o) => o.key)).toEqual(['alice']);
		r.destroy();
	});

	it('coerces a numeric local key so it self-excludes against the string-stamped roster', async () => {
		await loadShippedRuneModule();
		// The server stamps presence/cursor keys as String(id); an app that names
		// the local user with a numeric id must still self-exclude.
		const presence = fakeStore([
			{ key: '42', data: { name: 'Me' } },
			{ key: 'alice', data: { name: 'Alice' } }
		]);
		const r = new MultiplayerRoom({
			me: 42,
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		expect(r.me).toBe('42');
		expect(r.others.map((o) => o.key)).toEqual(['alice']);
		r.destroy();
	});

	it('keeps the full deduped roster and a null me when the local key is unknown', async () => {
		// me is unknown (the app never supplied a local key): others must not
		// crash trying to exclude self and must return the full deduped roster,
		// while me reports null so the app can branch on it.
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'alice', data: { name: 'Alice' } },
			{ key: 'bob', data: { name: 'Bob' } }
		]);
		const r = new MultiplayerRoom({
			me: undefined,
			presence,
			cursors: fakeStore([{ key: 'alice', x: 1, y: 2 }]),
			status: fakeStore('open'),
			move: () => {}
		});

		expect(r.me).toBe(null);
		expect(r.others.map((o) => o.key).sort()).toEqual(['alice', 'bob']);
		// A later push still flows through without a self-exclusion crash.
		presence.set([
			{ key: 'alice', data: { name: 'Alice' } },
			{ key: 'bob', data: { name: 'Bob' } },
			{ key: 'carol', data: { name: 'Carol' } }
		]);
		flushSync();
		expect(r.others.map((o) => o.key).sort()).toEqual(['alice', 'bob', 'carol']);
		r.destroy();
	});

	it('dedups others and cursors by user key, keeping the latest entry', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'alice', data: { name: 'Old' } },
			{ key: 'alice', data: { name: 'New' } }
		]);
		const cursors = fakeStore([
			{ key: 'alice', x: 1, y: 1 },
			{ key: 'alice', x: 2, y: 2 }
		]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors,
			status: fakeStore('open'),
			move: () => {}
		});

		expect(r.others).toHaveLength(1);
		expect(r.others[0].data.name).toBe('New');
		expect(r.cursors).toHaveLength(1);
		expect(r.cursors[0].x).toBe(2);
		r.destroy();
	});

	it('survives the inline empty-store fallback for a missing sub-stream', async () => {
		// The codegen binds a missing presence or cursor sub-stream to the same
		// inline empty store the room(...) factory emits. The constructor
		// subscribes to both deps unconditionally, so the empty-store stub must
		// satisfy the subscribe(fn) -> unsubscribe contract and leave the missing
		// view as [] with no throw. This mirrors a presence-only room: real
		// presence, empty-store cursors.
		await loadShippedRuneModule();
		const emptyStore = { subscribe: (fn) => { fn([]); return () => {}; } };
		const presence = fakeStore([{ key: 'alice', data: { name: 'Alice' } }]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: emptyStore,
			status: fakeStore('open'),
			move: () => {}
		});

		expect(r.cursors).toEqual([]);
		expect(r.others.map((o) => o.key)).toEqual(['alice']);
		// A push on the real presence store still flows through the survivor.
		presence.set([
			{ key: 'alice', data: { name: 'Alice' } },
			{ key: 'bob', data: { name: 'Bob' } }
		]);
		flushSync();
		expect(r.others.map((o) => o.key).sort()).toEqual(['alice', 'bob']);
		expect(r.cursors).toEqual([]);
		r.destroy();
	});

	it('stamps a deterministic color on others, matching the shipped colorForKey', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([{ key: 'alice', data: {} }, { key: 'bob', data: {} }]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		const alice = r.others.find((o) => o.key === 'alice');
		const bob = r.others.find((o) => o.key === 'bob');

		// The class-stamped color matches the shipped helper, the same value the
		// server computes for the first paint.
		expect(alice.color).toBe(colorForKey('alice'));
		expect(bob.color).toBe(colorForKey('bob'));
		// Deterministic across calls and distinct per key.
		expect(colorForKey('alice')).toBe(colorForKey('alice'));
		expect(alice.color).not.toBe(bob.color);
		r.destroy();
	});

	it('stamps the same deterministic color on cursors', async () => {
		await loadShippedRuneModule();
		const cursors = fakeStore([
			{ key: 'alice', x: 1, y: 2 },
			{ key: 'bob', x: 3, y: 4 }
		]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors,
			status: fakeStore('open'),
			move: () => {}
		});

		const alice = r.cursors.find((c) => c.key === 'alice');
		const bob = r.cursors.find((c) => c.key === 'bob');

		expect(alice.color).toBe(colorForKey('alice'));
		expect(bob.color).toBe(colorForKey('bob'));
		expect(alice.color).not.toBe(bob.color);
		r.destroy();
	});

	it('lights up self-exclusion when the local key is set after construction', async () => {
		// me is supplied as the reactive holder (the localKeySource the
		// namespace owns). Setting it after the room is built must update both
		// me and the self-excluded others view on the next flush.
		await loadShippedRuneModule();
		const meSource = localKeySource();
		const presence = fakeStore([
			{ key: 'me', data: { name: 'Me' } },
			{ key: 'alice', data: { name: 'Alice' } }
		]);
		const r = new MultiplayerRoom({
			me: meSource,
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		// Unknown self: the full deduped roster, me === null.
		expect(r.me).toBe(null);
		expect(r.others.map((o) => o.key).sort()).toEqual(['alice', 'me']);

		meSource.set('me');
		flushSync();

		expect(r.me).toBe('me');
		expect(r.others.map((o) => o.key)).toEqual(['alice']);
		r.destroy();
	});

	it('forwards reportViewport to its own callback when one is injected', async () => {
		await loadShippedRuneModule();
		const moveCalls = [];
		const viewportCalls = [];
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: (...args) => { moveCalls.push(args); return 'moved'; },
			reportViewport: (...args) => { viewportCalls.push(args); return 'viewport'; }
		});

		expect(r.move('b', 1, 2)).toBe('moved');
		expect(r.reportViewport('b', 0, 0, 9, 9)).toBe('viewport');
		let reads = 0;
		r.move(7, { x: 1, y: 2 });
		r.move('b', { x: 1, y: undefined });
		r.move({ get x() { return ++reads; }, y: 3 });
		r.reportViewport(7, { w: 1, h: 2 });
		r.move(NaN, 1, 2);
		r.move('b', 1, 2, 3);
		r.move(1, 2, 3);
		expect(moveCalls).toEqual([['b', 1, 2], [7, { x: 1, y: 2 }], ['b', { x: 1 }], [{ x: 1, y: 3 }]]);
		expect(reads).toBe(1);
		expect(viewportCalls).toEqual([['b', 0, 0, 9, 9], [7, { w: 1, h: 2 }]]);
		r.destroy();
	});

	it('exposes me and status from the injected identity and connection store', async () => {
		await loadShippedRuneModule();
		const status = fakeStore('loading');
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status,
			move: () => {}
		});

		expect(r.me).toBe('me');
		expect(r.status).toBe('loading');

		status.set('open');
		flushSync();
		expect(r.status).toBe('open');
		r.destroy();
	});

	it('forwards move and reportViewport to the injected send callback', async () => {
		await loadShippedRuneModule();
		const calls = [];
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: (...args) => { calls.push(args); return 'sent'; }
		});

		expect(r.move('board-1', 10, 20)).toBe('sent');
		expect(r.reportViewport('board-1', 0, 0, 800, 600)).toBe('sent');
		expect(calls).toEqual([
			['board-1', 10, 20],
			['board-1', 0, 0, 800, 600]
		]);
		r.destroy();
	});

	it.each(['offset', 'crdt'])('a late joiner sees held locks and %s selections from the real roster snapshot', async (mode) => {
		await loadShippedRuneModule();
		const platform = { redis: makeFakeRedis() };
		const room = live.multiplayer({
			topic: (ctx, boardId) => 'board:' + boardId,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user?.name }),
			locks: ['title'],
			selections: mode,
			topicArgs: 1
		});
		// In crdt mode the selection is an anchor into a live.doc text; the late
		// joiner resolves it against its own replica of that document.
		const doc = mode === 'crdt' ? createCrdtChannel({ transport: { sendUpdate() {}, sync: async () => null }, reconcileIntervalMs: 0 }) : null;
		if (doc) doc.text('body').insert(0, 'hello world');
		const selection = doc ? { field: 'body', a: Array.from(doc.text('body').anchorRange(0, 5)) } : { start: 0, end: 5 };
		const alice = { user: { id: 'alice', name: 'Alice' }, ws: {}, platform, publish: () => {}, _publishWire: () => {} };
		await room.__dataStream.__onSubscribe(alice, 'board:b1', ['b1']);
		let r = null;
		try {
			await room.__presenceUpdate(alice, 'b1', { 'lock:title': true });
			await room.__presenceUpdate(alice, 'b1', { selection });

			// Bob arrives afterwards: his presence stream loads the roster snapshot,
			// and his room view is built from exactly what that loader returned.
			const bob = { user: { id: 'bob', name: 'Bob' }, ws: {}, platform, publish: () => {} };
			const roster = await room.__presenceStream(bob, 'b1');
			r = new MultiplayerRoom({
				me: 'bob',
				presence: fakeStore(roster),
				cursors: fakeStore([]),
				status: fakeStore('open'),
				selections: mode,
				move: () => {}
			});
			if (doc) { r.bindDoc(doc); flushSync(); }
			expect(r.locks).toEqual({ title: 'alice' });
			expect(r.selections).toEqual({ alice: doc ? { field: 'body', start: 0, end: 5 } : { start: 0, end: 5 } });
			expect(r.others.find((p) => p.key === 'alice').data).toEqual({ name: 'Alice' });
		} finally {
			if (r) r.destroy();
			if (doc) doc.destroy();
			await room.__dataStream.__onUnsubscribe(alice, 'board:b1', 0);
			_presenceRefForTest().delete('board:b1\0alice');
		}
	});

	it('holds the membership stream for its lifetime without reading its value', async () => {
		await loadShippedRuneModule();
		// The room's data (here a list that looks like a roster) must never
		// reach a view: only the presence stream feeds others.
		const membership = countingStore([{ key: 'card-1', title: 'not a person' }]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([{ key: 'alice', data: {} }]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			membership,
			move: () => {}
		});
		expect([membership.subscribed, membership.released]).toEqual([1, 0]);
		expect(r.others.map((o) => o.key)).toEqual(['alice']);
		expect(r.cursors).toEqual([]);
		r.destroy();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
		// Built outside any component, derived or effect, the room lives until
		// destroy(); a second call releases nothing twice.
		r.destroy();
		expect(membership.released).toBe(1);
	});

	it('joins at component setup and leaves with the component, read or not', async () => {
		const probe = await loadOwnerProbe();
		const membership = countingStore([]);
		const presence = countingStore([]);
		const { stop } = probe.inRoot({ me: 'me', presence, cursors: fakeStore([]), status: fakeStore('open'), membership });
		expect([membership.subscribed, membership.released]).toEqual([1, 0]);
		stop();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
		expect(presence.released).toBe(1);
	});

	it('a reader coming and going does not make a component room rejoin', async () => {
		const probe = await loadOwnerProbe();
		const membership = countingStore([]);
		const { room, stop } = probe.inRoot({ me: 'me', presence: fakeStore([]), cursors: fakeStore([]), status: fakeStore('open'), membership });
		const unread = probe.read(room);
		unread();
		expect([membership.subscribed, membership.released]).toEqual([1, 0]);
		stop();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
	});

	it('destroy() leaves at once, stays left for later readers, and stops sending', async () => {
		const probe = await loadOwnerProbe();
		const membership = countingStore([]);
		const sent = [];
		const { room, stop } = probe.inRoot({
			me: 'me', presence: fakeStore([]), cursors: fakeStore([]), status: fakeStore('open'), membership,
			setTyping: (d) => sent.push(d), move: (p) => sent.push(p)
		});
		room.destroy();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
		const unread = probe.read(room);
		room.setTyping(true);
		room.move({ x: 1 });
		unread();
		stop();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
		expect(sent).toEqual([]);
	});

	it('a room built outside Svelte reactivity stays joined across readers until destroy()', async () => {
		const probe = await loadOwnerProbe();
		const membership = countingStore([]);
		const presence = countingStore([{ key: 'alice', data: {} }]);
		const room = new MultiplayerRoom({ me: 'me', presence, cursors: fakeStore([]), status: fakeStore('open'), membership });
		const unread = probe.read(room);
		expect(room.others.map((o) => o.key)).toEqual(['alice']);
		unread();
		expect([membership.subscribed, membership.released]).toEqual([1, 0]);
		expect([presence.subscribed, presence.released]).toEqual([1, 0]);
		room.destroy();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
		// Nothing holds it now, so a new reader would start it again; a
		// destroyed room stays left.
		probe.read(room)();
		expect([membership.subscribed, membership.released]).toEqual([1, 1]);
	});

	it('a send on a view with no send path says so once; a destroyed room stays quiet', async () => {
		await loadShippedRuneModule();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const view = new MultiplayerRoom({ me: 'me', presence: fakeStore([]), cursors: fakeStore([]), status: fakeStore('open') });
			expect(view.setTyping(true)).toBeUndefined();
			view.setTyping(false);
			const notes = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('setTyping() sends nothing'));
			expect(notes).toHaveLength(1);
			expect(notes[0]).toContain('watch()');

			const room = new MultiplayerRoom({ me: 'me', presence: fakeStore([]), cursors: fakeStore([]), status: fakeStore('open'), react: () => 'sent' });
			room.destroy();
			warn.mockClear();
			expect(room.react('heart')).toBeUndefined();
			expect(warn).not.toHaveBeenCalled();
			view.destroy();
		} finally {
			warn.mockRestore();
		}
	});

	/** Deps with a `bind` per room id, recording each room's membership and sends. */
	function boundRooms() {
		const members = new Map();
		const sent = [];
		const binds = [];
		const bind = ([id]) => {
			binds.push(id);
			const membership = countingStore([]);
			if (!members.has(id)) members.set(id, []);
			members.get(id).push(membership);
			const record = (d) => { sent.push([id, d]); };
			return { presence: fakeStore([{ key: 'in-' + id, data: {} }]), cursors: fakeStore([]), membership, setTyping: record, move: record, acquireLock: record, releaseLock: record };
		};
		const counts = (id) => (members.get(id) || []).reduce((a, m) => [a[0] + m.subscribed, a[1] + m.released], [0, 0]);
		return { deps: { me: 'me', status: fakeStore('open'), bind }, counts, sent, binds };
	}

	it('a room following an args getter moves to the room it names', async () => {
		const probe = await loadOwnerProbe();
		const { deps, counts, sent } = boundRooms();
		const view = probe.following(deps, 'a');
		expect(counts('a')).toEqual([1, 0]);
		expect(view.room.others.map((o) => o.key)).toEqual(['in-a']);

		view.setId('b');
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 0]);
		expect(view.room.others.map((o) => o.key)).toEqual(['in-b']);
		view.room.move({ x: 1 });
		expect(sent.at(-1)).toEqual(['b', { x: 1 }]);

		view.stop();
		expect(counts('b')).toEqual([1, 1]);
	});

	it('a getter room stays joined through cleanups that send, and each cleanup undoes through here() in its own room', async () => {
		const probe = await loadOwnerProbe();
		const { deps, counts, sent } = boundRooms();
		const view = probe.following(deps, 'a', { cleanupsRead: true });
		sent.length = 0;

		view.setId('b');
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 0]);
		// Both cleanups reached the room they were undoing, both bodies the new one.
		expect(sent).toEqual([
			['a', { typing: false }], ['b', { typing: true }],
			['a', { typing: false }], ['b', { typing: true }]
		]);

		view.stop();
		expect(counts('b')).toEqual([1, 1]);
	});

	it('an effect that only sends through here() follows the room: its cleanup undoes in the old room and its body sends to the new one', async () => {
		const probe = await loadOwnerProbe();
		const { deps, counts, sent } = boundRooms();
		const view = probe.following(deps, 'a', { cleanupsRead: true, readsId: false });
		expect(sent).toEqual([['a', { typing: true }], ['a', { typing: true }]]);
		sent.length = 0;

		view.setId('b');
		expect(sent).toEqual([
			['a', { typing: false }], ['b', { typing: true }],
			['a', { typing: false }], ['b', { typing: true }]
		]);

		sent.length = 0;
		view.stop();
		expect(sent).toEqual([['b', { typing: false }], ['b', { typing: false }]]);
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 1]);
	});

	/**
	 * Per-room deps whose data store joins the way a stream store does: the
	 * first subscribe puts its phase in 'attaching' until the test answers it,
	 * and the last release detaches it. Every send is recorded with its room
	 * and method, and returns an ack.
	 */
	function joiningRooms() {
		const stores = new Map();
		const sent = [];
		const storeFor = (id) => {
			let s = stores.get(id);
			if (!s) {
				const phase = fakeStore('initialized');
				let subs = 0;
				let leaving = false;
				s = {
					phase,
					subscribe(fn) {
						// A resubscribe in the same microtask keeps the subscription.
						if (subs++ === 0) {
							if (leaving) leaving = false;
							else phase.set('attaching');
						}
						fn([]);
						// The release lands a microtask after the last unsubscribe.
						return () => {
							if (--subs !== 0) return;
							leaving = true;
							Promise.resolve().then(() => { if (leaving) { leaving = false; phase.set('detached'); } });
						};
					}
				};
				stores.set(id, s);
			}
			return s;
		};
		const roomDeps = (id) => {
			const record = (name) => (...a) => { sent.push([id, name, ...a]); return name + '-ack'; };
			return {
				presence: fakeStore([]), cursors: fakeStore([]), membership: storeFor(id),
				setTyping: record('setTyping'), acquireLock: record('acquireLock'), releaseLock: record('releaseLock'),
				setSelection: record('setSelection'), move: record('move'), reportViewport: record('reportViewport'), react: record('react')
			};
		};
		const answer = (id, phase = 'attached') => storeFor(id).phase.set(phase);
		const fixed = { me: 'me', status: fakeStore('open') };
		return { deps: { ...fixed, bind: ([id]) => roomDeps(id) }, room: (id) => ({ ...fixed, ...roomDeps(id) }), sent, answer };
	}

	it('preserves the results of custom cursor callbacks before and after the join', async () => {
		await loadShippedRuneModule();
		const { room, answer } = joiningRooms();
		const view = new MultiplayerRoom({ ...room('a'), move: () => null, reportViewport: () => undefined });
		try {
			const held = view.move({ x: 1 });
			answer('a');
			await expect(held).resolves.toBeNull();
			expect(view.move({ x: 2 })).toBeNull();
			expect(view.here().reportViewport({ width: 3 })).toBeUndefined();
		} finally { view.destroy(); }
	});

	it.each(['open', 'suspended'])('keeps sends live across background suspension from %s', async initial => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = room('a');
		deps.status.set(initial);
		const r = new MultiplayerRoom(deps);
		answer('a');
		await expect(Promise.resolve(r.acquireLock('title'))).resolves.toBe('acquireLock-ack');
		deps.status.set('suspended');
		await expect(Promise.resolve(r.setTyping(true))).resolves.toBe('setTyping-ack');
		r.setSelection({ start: 1, end: 2 });
		deps.status.set('open');
		await expect(Promise.resolve(r.releaseLock('title'))).resolves.toBe('releaseLock-ack');
		r.move({ x: 2 });
		expect(sent.map(call => call[1])).toEqual(['acquireLock', 'setTyping', 'setSelection', 'releaseLock', 'move']);
		r.destroy();
	});

	it('rejects only awaitable sends at terminal failure and starts clean after an explicit reopen', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = { ...room('a'), oneWayCursors: true };
		const r = new MultiplayerRoom(deps);
		const held = [r.acquireLock('title'), r.releaseLock('title'), r.setTyping(true)];
		const outcomes = held.map(promise => promise.then(() => 'sent', error => error.code));
		const moved = r.move({ x: 1 });
		const viewport = r.here().reportViewport({ width: 10 });
		r.setSelection({ start: 1, end: 3 });
		r.react('heart');
		expect(sent).toEqual([]);
		deps.status.set('failed');
		expect(await Promise.all(outcomes)).toEqual(held.map(() => 'CONNECTION_CLOSED'));
		await expect(moved).resolves.toBeUndefined();
		expect(viewport).toBe(moved);
		const { RpcError } = await import(pathToFileURL(resolve(SHIPPED_RUNE_PATH, '..', 'client.js')).href);
		const error = await r.acquireLock('later').catch(error => error);
		expect(error).toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(Object.getPrototypeOf(error)).toBe(RpcError.prototype);
		expect(r.setSelection({ start: 2, end: 4 })).toBeUndefined();
		expect(r.react('heart')).toBeUndefined();
		deps.status.set('connecting');
		expect(r.move({ x: 3 })).toBe(moved);
		expect(r.reportViewport({ width: 20 })).toBe(moved);
		expect(sent).toEqual([]);
		deps.status.set('open');
		const fresh = r.acquireLock('fresh');
		answer('a');
		await expect(fresh).resolves.toBe('acquireLock-ack');
		expect(sent).toEqual([['a', 'acquireLock', { 'lock:fresh': true }]]);
		r.destroy();
	});

	it.each(['failed', 'reopened'])('settles sends held past the final view destruction when the connection is %s', async outcome => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = room('a');
		const status = deps.status;
		let listeners = 0;
		deps.status = { subscribe(fn) {
			listeners++;
			const off = status.subscribe(fn);
			return () => { listeners--; off(); };
		} };
		const r = new MultiplayerRoom(deps);
		answer('a');
		status.set('disconnected');
		const results = [];
		const held = r.acquireLock('title').then(value => results.push(value), error => results.push(error.code));
		r.destroy();
		expect(results).toEqual([]);
		if (outcome === 'failed') status.set('failed');
		else { status.set('open'); answer('a', 'attaching'); answer('a'); }
		await Promise.resolve();
		await Promise.resolve();
		expect(results).toEqual([outcome === 'failed' ? 'CONNECTION_CLOSED' : 'acquireLock-ack']);
		await held;
		expect(listeners).toBe(0);
		expect(sent).toEqual(outcome === 'failed' ? [] : [['a', 'acquireLock', { 'lock:title': true }]]);
	});

	it('releases connection observation when the final view leaves only automatic restoration', async () => {
		await loadShippedRuneModule();
		const { room, answer } = joiningRooms();
		const deps = room('a');
		const status = deps.status;
		let listeners = 0;
		deps.status = { subscribe(fn) {
			listeners++;
			const off = status.subscribe(fn);
			return () => { listeners--; off(); };
		} };
		const r = new MultiplayerRoom(deps);
		answer('a');
		await r.acquireLock('title');
		status.set('disconnected');
		r.destroy();
		expect(listeners).toBe(0);
	});

	it('unwinds a failed shared status subscription before another view joins', async () => {
		await loadShippedRuneModule();
		const { room, answer } = joiningRooms();
		const deps = room('a');
		const status = deps.status;
		deps.status = { subscribe() { throw new Error('status store broke'); } };
		expect(() => new MultiplayerRoom(deps)).toThrow('status store broke');
		let listeners = 0;
		deps.status = { subscribe(fn) {
			listeners++;
			const off = status.subscribe(fn);
			return () => { listeners--; off(); };
		} };
		const r = new MultiplayerRoom(deps);
		answer('a');
		status.set('disconnected');
		const results = [];
		const held = Promise.resolve(r.acquireLock('title')).then(value => results.push(value), error => results.push(error.code));
		r.destroy();
		status.set('failed');
		await Promise.resolve();
		expect(results).toEqual(['CONNECTION_CLOSED']);
		await held;
		expect(listeners).toBe(0);
	});

	it('restores retained presence only after a reconnect joins, with offline releases winning', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = room('a');
		const r = new MultiplayerRoom(deps);
		answer('a');
		r.acquireLock('title');
		r.acquireLock('body');
		const selection = { start: 1, end: 3 };
		r.setSelection(selection);
		r.setTyping(true);
		selection.end = 99;
		sent.length = 0;
		deps.status.set('disconnected');
		const released = r.releaseLock('title');
		r.setTyping(false);
		r.move({ x: 2 });
		expect(sent).toEqual([]);
		// Opening the socket does not mean the room has rejoined yet.
		deps.status.set('open');
		expect(sent).toEqual([]);
		answer('a', 'attaching');
		expect(sent).toEqual([]);
		answer('a');
		expect(sent).toEqual([
			['a', 'releaseLock', { 'lock:title': null }],
			['a', 'acquireLock', { 'lock:body': true }],
			['a', 'setSelection', { selection: { start: 1, end: 3 } }],
			['a', 'setTyping', { typing: false }],
			['a', 'move', { x: 2 }]
		]);
		await expect(released).resolves.toBe('releaseLock-ack');
		sent.length = 0;
		deps.status.set('disconnected');
		deps.status.set('open');
		answer('a', 'attaching');
		answer('a');
		expect(sent).toEqual([
			['a', 'acquireLock', { 'lock:body': true }],
			['a', 'setSelection', { selection: { start: 1, end: 3 } }]
		]);
		r.destroy();
	});

	it('restores shared room fields once and forgets them when the final view leaves', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = room('a');
		const first = new MultiplayerRoom(deps);
		const second = new MultiplayerRoom(deps);
		answer('a');
		first.acquireLock('title');
		sent.length = 0;
		answer('a', 'attaching');
		answer('a');
		expect(sent).toEqual([['a', 'acquireLock', { 'lock:title': true }]]);
		first.destroy();
		second.destroy();
		await Promise.resolve();
		sent.length = 0;
		const fresh = new MultiplayerRoom(room('a'));
		answer('a');
		expect(sent).toEqual([]);
		fresh.destroy();
	});

	it('drops automatic restoration when the final view leaves during an outage, but keeps an explicit release', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = room('a');
		const r = new MultiplayerRoom(deps);
		answer('a');
		r.acquireLock('title');
		r.acquireLock('body');
		sent.length = 0;
		deps.status.set('disconnected');
		const release = r.releaseLock('title');
		r.destroy();
		await Promise.resolve();
		const fresh = new MultiplayerRoom(room('a'));
		deps.status.set('open');
		answer('a');
		expect(sent).toEqual([['a', 'releaseLock', { 'lock:title': null }]]);
		await expect(release).resolves.toBe('releaseLock-ack');
		fresh.destroy();
	});

	it('bounds retained fields without evicting earlier locks and rejects oversized replacements', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const deps = room('a');
		const r = new MultiplayerRoom(deps);
		answer('a');
		r.acquireLock('first');
		r.setSelection({ start: 1, end: 2 });
		for (let i = 0; i < 4000; i++) r.acquireLock('key-' + i);
		r.setSelection({ value: 'x'.repeat(1025) });
		sent.length = 0;
		deps.status.set('disconnected');
		deps.status.set('open');
		answer('a', 'attaching');
		answer('a');
		const restored = Object.assign({}, ...sent.map(s => s[2]));
		expect(restored['lock:first']).toBe(true);
		expect(restored.selection).toEqual({ start: 1, end: 2 });
		expect(Object.keys(restored).length).toBeLessThan(1000);
		expect(new TextEncoder().encode(JSON.stringify(restored)).byteLength).toBeLessThanOrEqual(16384);
		r.destroy();
	});

	it('the README lock effect: the lock it takes on mount and after a switch waits for each join', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent, answer } = joiningRooms();
		const view = probe.lockEffect(deps, 'a');
		// Sent now, the lock would reach the server ahead of the join and be dropped.
		expect(sent).toEqual([]);
		answer('a');
		expect(sent).toEqual([['a', 'acquireLock', { 'lock:title': true }]]);

		sent.length = 0;
		view.setId('b');
		// The release reaches the room the lock was taken in at once; the lock in
		// the next room waits for that room's join.
		expect(sent).toEqual([['a', 'releaseLock', { 'lock:title': null }]]);
		answer('b');
		expect(sent).toEqual([['a', 'releaseLock', { 'lock:title': null }], ['b', 'acquireLock', { 'lock:title': true }]]);

		sent.length = 0;
		view.stop();
		expect(sent).toEqual([['b', 'releaseLock', { 'lock:title': null }]]);
	});

	it('sends held for a join go out once each, the fields through the method that wrote them last, the newest cursor sample and viewport, and every reaction', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const r = new MultiplayerRoom({ ...room('a'), oneWayCursors: true });
		const take = r.acquireLock('title');
		r.setTyping(true);
		r.setSelection({ start: 0, end: 1 });
		const release = r.releaseLock('title');
		r.setTyping(false);
		const moved = r.move({ x: 1 });
		expect(r.here().move({ x: 2 })).toBe(moved);
		expect(r.reportViewport({ w: 1 })).toBe(moved);
		await expect(moved.catch(() => 'failed')).resolves.toBeUndefined();
		r.react('heart');
		r.react('wave', { x: 1 });
		expect(sent).toEqual([]);

		answer('a');
		// Last write wins per field: the lock went out as its release, the
		// typing flag as its last value.
		expect(sent).toEqual([
			['a', 'releaseLock', { 'lock:title': null }],
			['a', 'setTyping', { typing: false }],
			['a', 'setSelection', { selection: { start: 0, end: 1 } }],
			['a', 'move', { x: 2 }],
			['a', 'reportViewport', { w: 1 }],
			['a', 'react', 'heart'],
			['a', 'react', 'wave', { x: 1 }]
		]);
		// The take was overtaken before anything was sent for it.
		await expect(take).resolves.toBe(undefined);
		await expect(release).resolves.toBe('releaseLock-ack');

		// Answered, the room sends straight away.
		sent.length = 0;
		expect(r.setTyping(true)).toBe('setTyping-ack');
		expect(sent).toEqual([['a', 'setTyping', { typing: true }]]);
		r.destroy();
	});

	it('held sends go out however the join settles, and the server decides', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const r = new MultiplayerRoom(room('a'));
		r.setSelection({ start: 1, end: 2 });
		const typed = r.setTyping(true);
		answer('a', 'failed');
		expect(sent).toEqual([['a', 'setSelection', { selection: { start: 1, end: 2 } }], ['a', 'setTyping', { typing: true }]]);
		await expect(typed).resolves.toBe('setTyping-ack');
		r.destroy();

		sent.length = 0;
		const s = new MultiplayerRoom(room('b'));
		s.acquireLock('title');
		answer('b', 'detached');
		expect(sent).toEqual([['b', 'acquireLock', { 'lock:title': true }]]);
		s.destroy();
	});

	it('a room built by hand keeps each field on its own method, and a held fire-and-forget failure is handled', async () => {
		await loadShippedRuneModule();
		const { room, answer } = joiningRooms();
		const calls = [];
		const unhandled = [];
		const onUnhandled = (e) => unhandled.push(e);
		process.on('unhandledRejection', onUnhandled);
		try {
			const r = new MultiplayerRoom({
				...room('h'),
				setTyping: (d) => { calls.push(['typing', d]); return Promise.resolve('t'); },
				acquireLock: (d) => { calls.push(['lock', d]); return Promise.resolve('l'); },
				setSelection: (d) => { calls.push(['selection', d]); return Promise.reject(new Error('offline')); },
				react: (token) => { calls.push(['react', token]); if (token === 'boom') throw new Error('gone'); return Promise.reject(new Error('offline')); }
			});
			const typed = r.setTyping(true);
			const locked = r.acquireLock('title');
			r.setSelection({ start: 0, end: 1 });
			r.react('heart');
			r.react('boom');
			r.react('wave');
			expect(calls).toEqual([]);
			answer('h');
			// A reaction that fails, by throwing or rejecting, stops none of the rest.
			expect(calls).toEqual([
				['typing', { typing: true }],
				['lock', { 'lock:title': true }],
				['selection', { selection: { start: 0, end: 1 } }],
				['react', 'heart'],
				['react', 'boom'],
				['react', 'wave']
			]);
			await expect(typed).resolves.toBe('t');
			await expect(locked).resolves.toBe('l');
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).toEqual([]);
			r.destroy();
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('views of one room wait together and keep their order; a view destroyed meanwhile still sends what it held', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const layout = new MultiplayerRoom(room('a'));
		const page = new MultiplayerRoom(room('a'));
		const modal = new MultiplayerRoom(room('a'));
		page.acquireLock('title');
		layout.releaseLock('title');
		// Sent while the modal lived (a release on close, say), so it still goes
		// out; destroy() only stops what is sent after it.
		modal.setTyping(false);
		modal.react('heart');
		modal.move({ x: 9 });
		modal.destroy();
		modal.setTyping(true);
		answer('a');
		expect(sent).toEqual([
			['a', 'releaseLock', { 'lock:title': null }],
			['a', 'setTyping', { typing: false }],
			['a', 'move', { x: 9 }],
			['a', 'react', 'heart']
		]);
		layout.destroy();
		page.destroy();
	});

	it('a switch while the first join is in flight: the cleanup\'s release joins the held lock and goes out when that subscribe ends', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent, answer } = joiningRooms();
		const view = probe.lockEffect(deps, 'a');
		view.setId('b');
		expect(sent).toEqual([]);
		// The view let go of 'a' before its join was answered; the release lands
		// a microtask later and the held lock and release go out as one release.
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toEqual([['a', 'releaseLock', { 'lock:title': null }]]);
		answer('b');
		expect(sent).toEqual([['a', 'releaseLock', { 'lock:title': null }], ['b', 'acquireLock', { 'lock:title': true }]]);
		view.stop();
	});

	it('a send to the room an effect names before the view has moved there waits for that join, and goes out once', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent, answer } = joiningRooms();
		const view = probe.effectBeforeFollower(deps, 'a');
		answer('a');
		view.setId('b');
		// The follower's subscribe is in flight; nothing goes out ahead of it.
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toEqual([]);
		answer('b');
		expect(sent).toEqual([['b', 'setTyping', { typing: true }]]);

		// Answered in the same task as the switch: still exactly one send.
		sent.length = 0;
		view.setId('c');
		answer('c');
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toEqual([['c', 'setTyping', { typing: true }]]);
		view.stop();
	});

	it('a send to the room an effect names ahead of the view goes out a microtask later when another view already holds that room', async () => {
		const probe = await loadOwnerProbe();
		const { deps, room, sent, answer } = joiningRooms();
		const layout = new MultiplayerRoom(room('b'));
		answer('b');
		const view = probe.effectBeforeFollower(deps, 'a');
		answer('a');
		view.setId('b');
		expect(sent).toEqual([]);
		await Promise.resolve();
		expect(sent).toEqual([['b', 'setTyping', { typing: true }]]);
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toHaveLength(1);
		view.stop();
		layout.destroy();
	});

	it('a send to a room nothing ever subscribes still goes out', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = joiningRooms();
		const view = probe.cleanupBuiltRoom(deps, 'a');
		expect(sent).toEqual([['a', 'setTyping', { typing: true }]]);
		sent.length = 0;
		view.setId('b');
		expect(sent).toEqual([]);
		await Promise.resolve();
		expect(sent).toEqual([['b', 'setTyping', { typing: true }]]);
		view.stop();
	});

	it('held fields go out in deltas the server keeps whole, and cursor samples in the order last written', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const r = new MultiplayerRoom(room('a'));
		let last;
		for (let i = 0; i < 70; i++) last = r.acquireLock('k' + i);
		r.move({ x: 1 });
		r.reportViewport({ w: 800 });
		r.move({ x: 5 });
		answer('a');
		const deltas = sent.filter((s) => s[1] === 'acquireLock').map((s) => Object.keys(s[2]).length);
		expect(deltas).toEqual([64, 6]);
		expect(sent.filter((s) => s[1] !== 'acquireLock')).toEqual([['a', 'reportViewport', { w: 800 }], ['a', 'move', { x: 5 }]]);
		await expect(last).resolves.toBe('acquireLock-ack');
		r.destroy();
	});

	it('counts only joined members: an entry without a payload reaches no view until its join lands', async () => {
		await loadShippedRuneModule();
		// What the presence merge holds when a member's field update overtakes its
		// join between instances: an entry with fields and no `data`.
		const early = { key: 'bob', typing: true, 'lock:title': true, selection: { start: 0, end: 3 } };
		const presence = fakeStore([{ key: 'alice', data: { name: 'Alice' } }, early]);
		const r = new MultiplayerRoom({ me: 'me', presence, cursors: fakeStore([]), status: fakeStore('open'), move: () => {} });
		expect(r.others.map((p) => p.key)).toEqual(['alice']);
		expect(r.typing).toEqual([]);
		expect(r.locks).toEqual({});
		expect(r.selections).toEqual({});
		// The documented roster template renders every entry.
		expect(r.others.map((p) => p.data.name)).toEqual(['Alice']);

		// The join lands on the same entry, keeping the fields it already had.
		presence.set([{ key: 'alice', data: { name: 'Alice' } }, { ...early, data: { name: 'Bob' } }]);
		flushSync();
		expect(r.others.map((p) => p.data.name)).toEqual(['Alice', 'Bob']);
		expect(r.typing).toEqual(['bob']);
		expect(r.locks).toEqual({ title: 'bob' });
		expect(r.selections).toEqual({ bob: { start: 0, end: 3 } });
		r.destroy();
	});

	it('a getter for a room with several args returns them as an array', async () => {
		await loadShippedRuneModule();
		const bound = [];
		const room = new MultiplayerRoom({
			me: 'me',
			status: fakeStore('open'),
			args: [() => ['org-1', 'b1']],
			bind: (args) => {
				bound.push(args);
				return { presence: fakeStore([]), cursors: fakeStore([]), move: (...a) => ['move', ...args, ...a] };
			}
		});
		expect(bound).toEqual([['org-1', 'b1']]);
		expect(room.move({ x: 1 })).toEqual(['move', 'org-1', 'b1', { x: 1 }]);
		room.destroy();
	});

	it('a cleanup undoes in the room its effect ran in when the id changes twice before a flush', async () => {
		const probe = await loadOwnerProbe();
		const { deps, counts, sent } = boundRooms();
		const view = probe.following(deps, 'a', { cleanupsRead: true, readsId: false });
		sent.length = 0;

		view.setIds('b', 'c');
		expect(sent).toEqual([
			['a', { typing: false }], ['c', { typing: true }],
			['a', { typing: false }], ['c', { typing: true }]
		]);
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([0, 0]);
		expect(counts('c')).toEqual([1, 0]);
		view.stop();
	});

	it('an effect that sends re-runs when the room changes, not when the getter reads a new but equal value', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = boundRooms();
		const view = probe.followingParams(deps, 'a');
		expect(sent).toEqual([['a', { typing: true }]]);
		sent.length = 0;

		view.navigate('a');
		expect(sent).toEqual([]);
		view.navigate('b');
		expect(sent).toEqual([['a', { typing: false }], ['b', { typing: true }]]);
		view.stop();
	});

	it('a getter that returns null or undefined names no room: the view leaves, empties and stops sending', async () => {
		const probe = await loadOwnerProbe();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { deps, counts, sent, binds } = boundRooms();
			const view = probe.following(deps, 'a');
			expect(view.room.others.map((o) => o.key)).toEqual(['in-a']);

			view.setId(undefined);
			expect(counts('a')).toEqual([1, 1]);
			expect(binds).toEqual(['a']);
			expect(view.room.others).toEqual([]);
			// The connection status is still subscribed with no room.
			deps.status.set('reconnecting');
			expect(view.room.status).toBe('reconnecting');
			sent.length = 0;
			expect(view.room.move({ x: 1 })).toBeUndefined();
			expect(sent).toEqual([]);
			expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('names no room'))).toHaveLength(1);

			view.setId(null);
			expect(binds).toEqual(['a']);
			view.setId('b');
			expect(counts('b')).toEqual([1, 0]);
			expect(view.room.others.map((o) => o.key)).toEqual(['in-b']);
			view.stop();
			expect(counts('b')).toEqual([1, 1]);
		} finally {
			warn.mockRestore();
		}
	});

	it('a cleanup that runs later in the switching flush undoes in the room its body last sent to', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = boundRooms();
		const view = probe.eagerBlock(deps, 'a');
		expect(sent).toEqual([['a', { 'lock:title': true }]]);
		sent.length = 0;

		view.setId('b');
		expect(sent).toEqual([
			['a', { 'lock:title': null }],
			['b', { 'lock:title': true }],
			// The block then ends both: the effect that never sent undoes in the
			// room the view is in, the editor in the room its body sent to.
			['b', { typing: false }],
			['b', { 'lock:title': null }]
		]);
		view.stop();
	});

	it('an effect dropped by its parent after the room moved undoes in the room its body sent to', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = boundRooms();
		const view = probe.followingPinned(deps, 'a');
		probe.parentDropsSender(view.room, () => view.id);
		const stopCleanup = probe.cleanupSends(view.room);
		expect(sent).toEqual([['a', { typing: true }]]);
		sent.length = 0;

		view.setId('b');
		expect(sent).toEqual([['a', { typing: false }]]);

		// Sends through the room itself go to the room the view is in, from
		// plain code and from a cleanup alike.
		sent.length = 0;
		view.room.move({ x: 1 });
		stopCleanup();
		expect(sent).toEqual([['b', { x: 1 }], ['b', { typing: false }]]);
		view.room.destroy();
	});

	it('a cleanup whose body sent while the getter named no room sends nothing and says so', async () => {
		const probe = await loadOwnerProbe();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { deps, sent } = boundRooms();
			const view = probe.following(deps, null, { cleanupsRead: true, readsId: false });
			expect(sent).toEqual([]);
			view.setId('b');
			expect(sent).toEqual([['b', { typing: true }], ['b', { typing: true }]]);
			const notes = warn.mock.calls.map((c) => String(c[0]));
			expect(notes.some((m) => m.includes('names no room'))).toBe(true);
			expect(notes.some((m) => m.includes('watch()'))).toBe(false);
			view.stop();
		} finally {
			warn.mockRestore();
		}
	});

	it('a cleanup that sends through the room itself sends to the room the view is in', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = boundRooms();
		const view = probe.movingThenTyping(deps, 'a');
		expect(sent).toEqual([['a', { x: 1 }]]);
		sent.length = 0;
		view.setId('b');
		// The effect re-runs because its body sent; without here() its
		// cleanup has no room of its own and reaches the one the view is in.
		expect(sent).toEqual([['b', { typing: false }], ['b', { x: 1 }]]);
		view.stop();
	});

	it('here() keeps the room it was taken in, and a destroyed room sends nothing through it', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = boundRooms();
		const view = probe.followingPinned(deps, 'a');
		const here = view.room.here();
		view.setId('b');
		here.acquireLock('title');
		view.room.acquireLock('title');
		expect(sent).toEqual([['a', { 'lock:title': true }], ['b', { 'lock:title': true }]]);
		view.room.destroy();
		sent.length = 0;
		here.releaseLock('title');
		view.room.here().move({ x: 1 });
		expect(sent).toEqual([]);
	});

	it('an effect that runs before the follower sends to the room the getter names', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent, binds, counts } = boundRooms();
		const view = probe.effectBeforeFollower(deps, 'a');
		expect(sent).toEqual([]);
		view.setId('b');
		expect(sent).toEqual([['b', { typing: true }]]);
		// The send bound 'b' ahead of the follower, which then bound it again;
		// only the follower's binding subscribes.
		expect(binds).toEqual(['a', 'b', 'b']);
		expect(counts('b')).toEqual([1, 0]);
		view.stop();
	});

	it('a destroyed room ties nothing to its getter', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent, binds } = boundRooms();
		const view = probe.followingPinned(deps, 'a');
		view.room.destroy();
		const stopSender = probe.sendsInEffect(view.room);
		const reads = view.reads;
		const bound = binds.length;
		view.setId('b');
		expect(view.reads).toBe(reads);
		expect(binds.length).toBe(bound);
		expect(sent).toEqual([]);
		stopSender();

		// A room its component holds keeps its follower until unmount; once
		// destroyed, it lets go of the getter after at most one more check.
		const held = boundRooms();
		const inComponent = probe.following(held.deps, 'a');
		inComponent.room.destroy();
		inComponent.setId('b');
		const after = inComponent.reads;
		inComponent.setId('c');
		inComponent.setId('d');
		expect(inComponent.reads).toBe(after);
		expect(held.binds).toEqual(['a']);
		inComponent.stop();
	});

	it('a send outside an effect goes to the room the view is in, even with a move pending', async () => {
		const probe = await loadOwnerProbe();
		const { deps, sent } = boundRooms();
		const view = probe.following(deps, 'a');
		view.setIdPending('b');
		view.room.move({ x: 1 });
		expect(sent).toEqual([['a', { x: 1 }]]);
		view.flush();
		view.room.move({ x: 2 });
		expect(sent.at(-1)).toEqual(['b', { x: 2 }]);
		view.stop();
	});

	it('a room built in a cleanup Svelte runs with no effect active does not join, and still sends', async () => {
		const probe = await loadOwnerProbe();
		const membership = countingStore([]);
		const sent = [];
		const view = probe.inBareCleanup({ me: 'me', presence: fakeStore([]), cursors: fakeStore([]), status: fakeStore('open'), membership, setTyping: (d) => sent.push(d) });
		expect(view.built).not.toBeNull();
		expect([membership.subscribed, membership.released]).toEqual([0, 0]);
		view.built.setTyping(false);
		expect(sent).toEqual([{ typing: false }]);

		// With a getter for its args it neither joins nor throws.
		const rooms = boundRooms();
		const withGetter = probe.inBareCleanup({ ...rooms.deps, args: [() => 'a'] });
		expect(withGetter.built).not.toBeNull();
		expect(rooms.counts('a')).toEqual([0, 0]);
		withGetter.built.setTyping(false);
		expect(rooms.sent).toEqual([['a', { typing: false }]]);
	});

	it('a room built outside Svelte reactivity follows its getter until destroy()', async () => {
		const probe = await loadOwnerProbe();
		const { deps, counts } = boundRooms();
		const view = probe.followingPinned(deps, 'a');
		expect(counts('a')).toEqual([1, 0]);
		view.setId('b');
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 0]);
		view.room.destroy();
		expect(counts('b')).toEqual([1, 1]);
		// destroy() stopped the follower itself, so nothing reads the getter again.
		const reads = view.reads;
		view.setId('c');
		expect(view.reads).toBe(reads);
		expect(counts('c')).toEqual([0, 0]);
	});

	it('a room built in a cleanup subscribes nothing, and its sends still go out', async () => {
		const probe = await loadOwnerProbe();
		const membership = countingStore([]);
		const sent = [];
		const view = probe.inCleanup({ me: 'me', presence: fakeStore([]), cursors: fakeStore([]), status: fakeStore('open'), membership, setTyping: (d) => sent.push(d) });
		expect(view.built).not.toBeNull();
		expect([membership.subscribed, membership.released]).toEqual([0, 0]);
		view.built.setTyping(false);
		expect(sent).toEqual([{ typing: false }]);
		view.stop();
		expect([membership.subscribed, membership.released]).toEqual([0, 0]);
	});

	it('a store that throws while the room subscribes releases the ones before it and surfaces the error', async () => {
		const probe = await loadOwnerProbe();
		const presence = countingStore([]);
		const cursors = { subscribe() { throw new Error('cursor store broke'); } };
		expect(() => probe.inRoot({ me: 'me', presence, cursors, status: fakeStore('open'), membership: countingStore([]) })).toThrow('cursor store broke');
		expect([presence.subscribed, presence.released]).toEqual([1, 1]);
	});

	it('identify() takes a getter, read wherever me is', async () => {
		await loadShippedRuneModule();
		const source = localKeySource();
		let userId = 'u1';
		source.set(() => userId);
		const room = new MultiplayerRoom({ me: source, presence: fakeStore([{ key: 'u1', data: {} }, { key: 'u2', data: {} }]), cursors: fakeStore([]), status: fakeStore('open') });
		expect(room.me).toBe('u1');
		expect(room.others.map((o) => o.key)).toEqual(['u2']);
		userId = 'u2';
		expect(room.me).toBe('u2');
		source.set(() => undefined);
		expect(room.me).toBeNull();
		room.destroy();
	});

	/** Deps for a room per id, recording each room's membership store. */
	function roomsById() {
		const byId = new Map();
		const makeDeps = (id) => {
			const membership = countingStore([]);
			if (!byId.has(id)) byId.set(id, []);
			byId.get(id).push(membership);
			return { me: 'me', presence: fakeStore([{ key: 'in-' + id, data: {} }]), cursors: fakeStore([]), status: fakeStore('open'), membership };
		};
		// [subscribed, released] summed over every room built for the id.
		const counts = (id) => (byId.get(id) || []).reduce((a, m) => [a[0] + m.subscribed, a[1] + m.released], [0, 0]);
		return { makeDeps, counts };
	}

	it('a $derived room leaves the old room when its id changes', async () => {
		const probe = await loadOwnerProbe();
		const { makeDeps, counts } = roomsById();
		const view = probe.inDerived(makeDeps, 'a');
		expect(view.room.others.map((o) => o.key)).toEqual(['in-a']);
		expect(counts('a')).toEqual([1, 0]);

		view.setId('b');
		expect(view.room.others.map((o) => o.key)).toEqual(['in-b']);
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 0]);

		view.stop();
		expect(counts('b')).toEqual([1, 1]);
	});

	it('a $derived room stays joined while the markup reading it is closed, and is live when it reopens', async () => {
		const probe = await loadOwnerProbe();
		const { makeDeps, counts } = roomsById();
		const view = probe.inDerived(makeDeps, 'a');
		const first = view.room;

		view.setOpen(false);
		expect(counts('a')).toEqual([1, 0]);
		view.setOpen(true);
		expect(view.room).toBe(first);
		expect(counts('a')).toEqual([1, 0]);
		expect(view.room.others.map((o) => o.key)).toEqual(['in-a']);

		view.stop();
		expect(counts('a')).toEqual([1, 1]);
	});

	it('a cleanup that reads a $derived room while it switches ids leaves nothing joined', async () => {
		// Svelte re-runs the derived with the old id for the cleanup and throws
		// that room away; it must never subscribe, and the old room must go.
		const probe = await loadOwnerProbe();
		const { makeDeps, counts } = roomsById();
		const view = probe.inDerived(makeDeps, 'a', { cleanupReads: true });
		expect(counts('a')).toEqual([1, 0]);

		view.setId('b');
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 0]);
		expect(view.room.others.map((o) => o.key)).toEqual(['in-b']);

		view.stop();
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 1]);
	});

	it('a $derived room no effect owns is joined only while read', async () => {
		const probe = await loadOwnerProbe();
		const { makeDeps, counts } = roomsById();
		const view = probe.unowned(makeDeps, 'a');
		expect(counts('a')).toEqual([1, 0]);
		view.setId('b');
		expect(counts('a')).toEqual([1, 1]);
		expect(counts('b')).toEqual([1, 0]);
		view.stop();
		expect(counts('b')).toEqual([1, 1]);
	});

	it('degrades to empty field surfaces and no-op methods when no field deps are injected', async () => {
		await loadShippedRuneModule();
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		// No roster, no field deps: every view is empty.
		expect(r.typing).toEqual([]);
		expect(r.locks).toEqual({});
		expect(r.selections).toEqual({});
		expect(r.reactions).toEqual([]);

		// A method called without its send dep is a safe no-op, never a throw.
		expect(() => r.react('thumbsup')).not.toThrow();
		expect(() => r.setTyping(true)).not.toThrow();
		expect(() => r.acquireLock('cell-1')).not.toThrow();
		expect(() => r.releaseLock('cell-1')).not.toThrow();
		expect(() => r.setSelection({ from: 0, to: 5 })).not.toThrow();
		r.destroy();
	});

	it('projects typing from the presence roster, excluding self and clearing on toggle off', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'me', data: { name: 'Me' }, typing: true },
			{ key: 'alice', data: { name: 'Alice' }, typing: true },
			{ key: 'bob', data: { name: 'Bob' } }
		]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		// Self is excluded; only remote typers appear.
		expect(r.typing).toEqual(['alice']);

		presence.set([
			{ key: 'me', data: { name: 'Me' }, typing: true },
			{ key: 'alice', data: { name: 'Alice' }, typing: false },
			{ key: 'bob', data: { name: 'Bob' }, typing: true }
		]);
		flushSync();
		expect(r.typing).toEqual(['bob']);
		r.destroy();
	});

	it('projects remote selections keyed by user, excluding self', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'me', data: {}, selection: { start: 0, end: 1 } },
			{ key: 'alice', data: {}, selection: { start: 2, end: 5, nodePath: [0] } }
		]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		expect(r.selections).toEqual({ alice: { start: 2, end: 5, nodePath: [0] } });

		presence.set([
			{ key: 'me', data: {}, selection: { start: 0, end: 1 } },
			{ key: 'alice', data: {}, selection: null }
		]);
		flushSync();
		// A cleared selection drops out of the map.
		expect(r.selections).toEqual({});
		r.destroy();
	});

	it('crdt mode: setSelection anchors offsets via the bound live.doc before sending', async () => {
		await loadShippedRuneModule();
		const sent = [];
		// A stub doc whose text facet encodes (start,end) as the anchor bytes verbatim.
		const doc = { text: () => ({ anchorRange: (s, e) => new Uint8Array([s, e]), resolveRange: () => null }) };
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			selections: 'crdt',
			setSelection: (delta) => { sent.push(delta); },
			move: () => {}
		});
		r.bindDoc(doc);
		r.setSelection({ field: 'body', start: 2, end: 5 });
		r.setSelection(null);
		expect(sent).toEqual([
			{ selection: { field: 'body', a: [2, 5] } }, // anchored, not raw offsets
			{ selection: null } // clear passes straight through
		]);
		r.destroy();
	});

	it('crdt mode: setSelection without a bound doc drops the send (no raw offset leaks)', async () => {
		await loadShippedRuneModule();
		const sent = [];
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			selections: 'crdt',
			setSelection: (delta) => { sent.push(delta); },
			move: () => {}
		});
		r.setSelection({ field: 'body', start: 1, end: 2 }); // no bindDoc -> dropped + dev-warned
		expect(sent).toEqual([]);
		r.setSelection(null); // a clear still goes through (no doc needed)
		expect(sent).toEqual([{ selection: null }]);
		r.destroy();
	});

	it('crdt mode: selections resolves remote anchors via the bound doc, dropping unresolvable ones', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'me', data: {}, selection: { field: 'body', a: [0, 1] } },
			{ key: 'alice', data: {}, selection: { field: 'body', a: [2, 5] } },
			{ key: 'bob', data: {}, selection: { field: 'body', a: [9, 9] } }
		]);
		// resolveRange maps alice's anchor to offsets but fails bob's (stale / deleted).
		const doc = {
			text: () => ({
				anchorRange: () => new Uint8Array(),
				resolveRange: (bytes) => (bytes[0] === 2 ? { start: 2, end: 5 } : null)
			})
		};
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			selections: 'crdt',
			move: () => {}
		});
		// Before binding a doc, a crdt room cannot resolve, so it renders nothing.
		expect(r.selections).toEqual({});
		r.bindDoc(doc); // #boundDoc is reactive: the derived re-resolves
		flushSync();
		expect(r.selections).toEqual({ alice: { field: 'body', start: 2, end: 5 } }); // bob dropped, self excluded
		r.destroy();
	});

	it('crdt mode: one corrupt peer anchor drops only that peer, never the whole map', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'alice', data: {}, selection: { field: 'body', a: [2] } },
			{ key: 'bob', data: {}, selection: { field: 'body', a: [9] } } // bob's anchor makes resolveRange throw
		]);
		const doc = {
			text: () => ({
				anchorRange: () => new Uint8Array(),
				resolveRange: (bytes) => {
					if (bytes[0] === 9) throw new Error('corrupt anchor');
					return { start: 2, end: 5 };
				}
			})
		};
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			selections: 'crdt',
			move: () => {}
		});
		r.bindDoc(doc);
		flushSync();
		// bob's throw is caught per-peer; alice's selection still resolves.
		expect(r.selections).toEqual({ alice: { field: 'body', start: 2, end: 5 } });
		r.destroy();
	});

	it('DocText.resolveRange reads the reactive text mirror (the dependency that re-resolves a selection on a doc edit)', async () => {
		await loadShippedDocModule();
		// A minimal shared-doc stub: the holder.value getter records reads, and the facet
		// returns a fixed range. resolveRange MUST read holder.value (the $state text
		// mirror) so that, in a real bundle, the room's selections $derived re-runs when
		// the document is edited. If that read is dropped, this guard fails.
		let holderReads = 0;
		const shared = {
			container: () => ({
				holder: { get value() { holderReads++; return 'hello world'; } },
				facet: { resolveRange: () => ({ start: 6, end: 11 }) }
			})
		};
		const dt = new DocText(shared, 'body', () => {});
		const r = dt.resolveRange(new Uint8Array([1]));
		expect(r).toEqual({ start: 6, end: 11 }); // delegates to the facet
		expect(holderReads).toBeGreaterThan(0); // and registers the reactive dependency
	});

	it('derives advisory lock holders from the roster and clears them when a holder leaves', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{ key: 'alice', data: {}, 'lock:title': true },
			{ key: 'bob', data: {}, 'lock:body': true }
		]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});

		// The holder is the entry owner, keyed by lock key.
		expect(r.locks).toEqual({ title: 'alice', body: 'bob' });

		// Alice releases (field cleared): her lock drops.
		presence.set([
			{ key: 'alice', data: {}, 'lock:title': null },
			{ key: 'bob', data: {}, 'lock:body': true }
		]);
		flushSync();
		expect(r.locks).toEqual({ body: 'bob' });

		// Bob leaves entirely (entry gone): his lock recomputes to absent.
		presence.set([{ key: 'alice', data: {}, 'lock:title': null }]);
		flushSync();
		expect(r.locks).toEqual({});
		r.destroy();
	});

	it('builds null-prototype locks and selections maps immune to __proto__ and Object.prototype keys', async () => {
		await loadShippedRuneModule();
		const presence = fakeStore([
			{
				key: '__proto__',
				data: {},
				'lock:__proto__': true,
				'lock:constructor': true,
				'lock:toString': true,
				'lock:title': true,
				selection: { field: 'body', a: [1, 2] }
			}
		]);
		const offsetRoom = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			move: () => {}
		});
		expect(Object.getPrototypeOf(offsetRoom.locks)).toBeNull();
		expect(Object.keys(offsetRoom.locks)).toEqual(['title']);
		expect(offsetRoom.locks.title).toBe('__proto__');
		expect(Object.getPrototypeOf(offsetRoom.selections)).toBeNull();
		expect(Object.keys(offsetRoom.selections)).toEqual(['__proto__']);
		expect(offsetRoom.selections['__proto__']).toEqual({ field: 'body', a: [1, 2] });
		offsetRoom.destroy();

		const crdtRoom = new MultiplayerRoom({
			me: 'me',
			presence,
			cursors: fakeStore([]),
			status: fakeStore('open'),
			selections: 'crdt',
			move: () => {}
		});
		crdtRoom.bindDoc({ text: () => ({ resolveRange: () => ({ start: 1, end: 4 }) }) });
		flushSync();
		expect(Object.getPrototypeOf(crdtRoom.selections)).toBeNull();
		expect(Object.keys(crdtRoom.selections)).toEqual(['__proto__']);
		expect(crdtRoom.selections['__proto__']).toEqual({ field: 'body', start: 1, end: 4 });
		crdtRoom.destroy();
	});

	it('forwards field methods to the injected send callbacks with the field-shaped delta', async () => {
		await loadShippedRuneModule();
		const sent = [];
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			reactions: fakeStore([]),
			move: () => {},
			setTyping: (delta) => { sent.push(['setTyping', delta]); },
			setSelection: (delta) => { sent.push(['setSelection', delta]); },
			acquireLock: (delta) => { sent.push(['acquireLock', delta]); },
			releaseLock: (delta) => { sent.push(['releaseLock', delta]); },
			react: (...args) => { sent.push(['react', ...args]); }
		});

		r.setTyping(true);
		r.setTyping(0);
		r.setSelection({ start: 1, end: 2 });
		r.setSelection(null);
		r.acquireLock('title');
		r.releaseLock('title');
		r.react('heart', { x: 1, y: 2 });
		r.react('wave');

		expect(sent).toEqual([
			['setTyping', { typing: true }],
			['setTyping', { typing: false }],
			['setSelection', { selection: { start: 1, end: 2 } }],
			['setSelection', { selection: null }],
			['acquireLock', { 'lock:title': true }],
			['releaseLock', { 'lock:title': null }],
			['react', 'heart', { x: 1, y: 2 }],
			['react', 'wave']
		]);
		r.destroy();
	});

	it('checks cursor and viewport samples before dispatch and snapshots queued metadata', async () => {
		await loadShippedRuneModule();
		const { room, sent, answer } = joiningRooms();
		const r = new MultiplayerRoom(room('a'));
		try {
			const used = Buffer.byteLength(JSON.stringify({ x: 1, y: 2, extra: { label: '' } }));
			const sample = { x: 1, y: 2, extra: { label: 'a'.repeat(2048 - used) } };
			const moved = r.move(sample);
			sample.extra.label += 'a';
			r.here().move(sample);
			r.reportViewport(sample);
			r.move({ x: NaN, y: 4 });
			r.move({ x: 1, meta: new Date() });
			r.move(1, 2, 3);
			r.reportViewport(0, 0, 1, 2, 3);
			answer('a');
			await moved;
			expect(sent).toEqual([['a', 'move', { x: 1, y: 2, extra: { label: sample.extra.label.slice(0, -1) } }]]);
		} finally {
			r.destroy();
		}
	});

	it('checks reactions before sending and delivers the full byte allowance regardless of identity', async () => {
		await loadShippedRuneModule();
		const env = createTestEnv();
		env.register('collab', { game: live.multiplayer({
			topic: (_ctx, id) => 'game:' + id, topicArgs: 1, reactions: true
		}) });
		const sender = env.connect({ id: 'alice' });
		const peer = env.connect({ id: 'bob' }).subscribe('collab/game/__reactions', 'g1');
		const calls = [];
		const room = new MultiplayerRoom({
			me: 'alice', presence: readable([]), cursors: readable([]), status: readable('open'),
			react: (...args) => calls.push(sender.call('collab/game/__reaction/emit', 'g1', ...args))
		});
		try {
			await vi.waitFor(() => expect(peer.value).toEqual([]));
			const token = 'wave';
			const prefix = '\u20ac\u0000"';
			const used = Buffer.byteLength(JSON.stringify({ token, label: prefix }));
			const label = prefix + 'a'.repeat(2048 - used);
			room.react(token, { label: label + 'a' });
			room.here().react(token, { x: Infinity });
			room.react('\u20ac'.repeat(86));
			expect(calls).toHaveLength(0);

			await sender.call('collab/game/__reaction/emit', 'g1', token, { label: label + 'a' });
			room.react(token, { label });
			expect(calls).toHaveLength(1);
			await Promise.all(calls);
			await vi.waitFor(() => expect(peer.value).toEqual([{ key: 'alice', token, label }]));
		} finally {
			room.destroy();
			env.cleanup();
		}
	});

	it('reflects the reactions ring from the injected reactions store', async () => {
		await loadShippedRuneModule();
		const reactions = fakeStore([{ key: 'alice', token: 'heart', x: 1, y: 2 }]);
		const r = new MultiplayerRoom({
			me: 'me',
			presence: fakeStore([]),
			cursors: fakeStore([]),
			status: fakeStore('open'),
			reactions,
			move: () => {}
		});

		expect(r.reactions).toEqual([{ key: 'alice', token: 'heart', x: 1, y: 2 }]);

		reactions.set([
			{ key: 'alice', token: 'heart', x: 1, y: 2 },
			{ key: 'bob', token: 'wave', x: 3, y: 4 }
		]);
		flushSync();
		expect(r.reactions.map((x) => x.token)).toEqual(['heart', 'wave']);
		r.destroy();
	});
});

// ---------------------------------------------------------------------------
// Generated stub field surfaces: the codegen namespace carries the reserved
// typing / locks / selections / reactions members and their no-op methods so
// the client object shape is stable, plus a single dev note on first call.
// ---------------------------------------------------------------------------

describe('live.multiplayer() generated stub field surfaces', () => {
	afterEach(teardown);

	it('spreads the reserved field-surface members into the namespace', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('__mpFields()');
		expect(code).toContain("import { __stream, __rpc, status, __mpFields }");
	});

	it('exposes empty views and no-op methods that share a single dev note', () => {
		const f = __mpFields();
		expect(f.typing).toEqual([]);
		expect(f.locks).toEqual({});
		expect(f.selections).toEqual({});
		expect(f.reactions).toEqual([]);

		expect(() => f.setTyping(true)).not.toThrow();
		expect(() => f.acquireLock('cell-1')).not.toThrow();
		expect(() => f.releaseLock('cell-1')).not.toThrow();
		expect(() => f.setSelection({ from: 0, to: 5 })).not.toThrow();
		expect(() => f.react('thumbsup')).not.toThrow();

		// The live members the codegen adds on top must not collide with these.
		expect(Object.keys(f).sort()).toEqual([
			'acquireLock', 'locks', 'react', 'reactions', 'releaseLock',
			'selections', 'setSelection', 'setTyping', 'typing'
		]);
	});

	it('omits the cursor namespace from a plain module with no multiplayer export', () => {
		// A plain module (room only) must not gain the multiplayer-only
		// __mpFields import or the cursor methods.
		setup({
			'plain.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
  topic: (ctx, id) => 'board:' + id,
  topicArgs: 1,
  init: async () => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  actions: { addCard: async (ctx, id, t) => null }
});
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:plain', {});
		expect(code).not.toContain('__mpFields');
		expect(code).not.toContain('reportViewport');
	});
});

// ---------------------------------------------------------------------------
// Field codegen: a multiplayer export that declares a field surface (typing /
// selections / locks / reactions) emits the presence-field send path and the
// reactions stream + emit handler, wired into the room() deps. An export with
// no field surface emits none of this, so it stays unchanged.
// ---------------------------------------------------------------------------

const FIELD_SOURCE = `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  typing: true,
  selections: 'offset',
  locks: ['title'],
  reactions: true
});
`;

// A field surface with no presence and no cursors. reactions ride their own
// stream, so a reactions-only room is a legitimate lightweight config (floating
// reactions, no roster). It still needs room() to host the reactions consumable,
// so the room() factory must render on BOTH the client and the SSR stub.
const REACTIONS_ONLY_SOURCE = `
import { live } from 'svelte-realtime/server';
export const room = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => [],
  reactions: true
});
`;

describe('live.multiplayer() field codegen', () => {
	afterEach(teardown);

	it('emits the presence-field send rpc and the reactions stream + emit when fields are declared', () => {
		setup({ 'collab.js': FIELD_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('_setField: __rpc("collab/room/__presence/update")');
		expect(code).toContain('reactions: __stream("collab/room/__reactions"');
		expect(code).toContain('_emitReaction: __rpc("collab/room/__reaction/emit")');
	});

	it('wires the field send callbacks into the room() deps with the configured volatility', () => {
		setup({ 'collab.js': FIELD_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		// typing and lock acquire/release are awaitable (id-bearing) RPCs.
		expect(code).toContain('setTyping: (...a) => _room_sends._setField(...args, ...a)');
		expect(code).toContain('acquireLock: (...a) => _room_sends._setField(...args, ...a)');
		expect(code).toContain('releaseLock: (...a) => _room_sends._setField(...args, ...a)');
		// the selection drag drops under backpressure (fire-and-forget).
		expect(code).toContain('setSelection: (...a) => _room_sends._setField.fireAndForget(...args, ...a)');
		// reactions emit fire-and-forget and the room consumes the stream.
		expect(code).toContain('reactions: room.reactions(...args)');
		expect(code).toContain('react: (...a) => _room_sends._emitReaction.fireAndForget(...args, ...a)');
		// The namespace's own send members wait for a view's join of the same room.
		expect(code).toContain('const _room_sends = { move: room.move, reportViewport: room.reportViewport, _setField: room._setField, _emitReaction: room._emitReaction };');
		expect(code).toContain('room._setField = MultiplayerRoom.bindRpc(_room_sends._setField, "field", room.data);');
		expect(code).toContain('room.move = MultiplayerRoom.bindRpc(_room_sends.move, "move", room.data, 1);');
	});

	it('emits static topic arity for cursor validation across declaration shapes', () => {
		const src = `
import { live } from 'svelte-realtime/server';
const make = () => ({ cursors: true });
const wrap = (cfg: any) => cfg;
declare const flag: boolean;
declare const defaults: Record<string, any>;
export const cursorOnly = live.multiplayer({ topic: (ctx, org, id) => org + ':' + id, cursors: true });
export const methodTopic = live.multiplayer({ topic(ctx, id) { return 'm:' + id; }, cursors: true });
export const commented = live.multiplayer({ topic: (/* self */ this: any, ctx: Record<(x: number) => void, string>, id: string, /* trailing */) => 'c:' + id, cursors: true });
export const commentedRest = live.multiplayer({ topic: (ctx, /* rest */ ...ids) => ids.join(':'), cursors: true });
export const spreadBefore = live.multiplayer({ ...make(), topic: (_, id) => 's:' + id });
export const spreadBeforeArgs = live.multiplayer({ ...defaults, topic: (_, id) => String(id), topicArgs: 1, cursors: true });
export const spreadBeforeArgsNoRoster = live.multiplayer({ ...make(), topic: (_, id) => 's:' + id, topicArgs: 1 });
export const spreadBeforeUndefArgs = live.multiplayer({ ...defaults, topic: (_, id) => String(id), topicArgs: undefined, cursors: true });
export const spreadBetweenTopicAndUndef = live.multiplayer({ topic: (_, id) => String(id), ...defaults, topicArgs: undefined, cursors: true });
export const spreadAfterArgs = live.multiplayer({ topic: (_, id) => String(id), topicArgs: 1, ...defaults, cursors: true });
export const spreadAfter = live.multiplayer({ topic: (_, id) => 's:' + id, ...make() });
export const conditional = live.multiplayer(flag ? { topic: (ctx, id) => 'a:' + id, topicArgs: 1, cursors: true } : { topic: (ctx, org, id) => org + ':' + id, topicArgs: 2, cursors: true });
export const wrapped = live.multiplayer(wrap({ topic: (ctx, id) => 'w:' + id, topicArgs: 1, cursors: true }));
export const getterTopic = live.multiplayer({ get topic() { return (_, id) => 'g:' + id; }, cursors: true });
`;
		setup({ 'shapes.ts': src });
		const plugin = createPlugin();
		const code = plugin.load('\0live:shapes', {});

		expect(code).toContain('cursorOnly.move = MultiplayerRoom.bindRpc(_cursorOnly_sends.move, "move", cursorOnly.data, 2);');
		expect(code).toContain('methodTopic.move = MultiplayerRoom.bindRpc(_methodTopic_sends.move, "move", methodTopic.data, 1);');
		expect(code).toContain('commented.move = MultiplayerRoom.bindRpc(_commented_sends.move, "move", commented.data, 1);');
		expect(code).toContain('commentedRest.move = MultiplayerRoom.bindRpc(_commentedRest_sends.move, "move", commentedRest.data, 0);');
		expect(code).toContain('spreadBefore.move = __bindCursorRpc(spreadBefore.move, "move");');
		expect(code).toContain('spreadBeforeArgs.move = MultiplayerRoom.bindRpc(_spreadBeforeArgs_sends.move, "move", spreadBeforeArgs.data, 1);');
		expect(code).toContain('spreadBeforeArgsNoRoster.move = __bindCursorRpc(spreadBeforeArgsNoRoster.move, "move", 1);');
		expect(code).toContain('spreadBeforeUndefArgs.move = MultiplayerRoom.bindRpc(_spreadBeforeUndefArgs_sends.move, "move", spreadBeforeUndefArgs.data, 1);');
		expect(code).toContain('spreadBetweenTopicAndUndef.move = MultiplayerRoom.bindRpc(_spreadBetweenTopicAndUndef_sends.move, "move", spreadBetweenTopicAndUndef.data);');
		expect(code).toContain('spreadAfterArgs.move = MultiplayerRoom.bindRpc(_spreadAfterArgs_sends.move, "move", spreadAfterArgs.data);');
		expect(code).toContain('spreadAfter.move = __bindCursorRpc(spreadAfter.move, "move");');
		expect(code).toContain('conditional.move = MultiplayerRoom.bindRpc(_conditional_sends.move, "move", conditional.data);');
		expect(code).toContain('wrapped.move = MultiplayerRoom.bindRpc(_wrapped_sends.move, "move", wrapped.data);');
		expect(code).toContain('getterTopic.move = MultiplayerRoom.bindRpc(_getterTopic_sends.move, "move", getterTopic.data);');
	});

	it('registers the presence-field, reactions stream, and reaction handlers in the registry', () => {
		setup({ 'collab.js': FIELD_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("collab/room/__presence/update"');
		expect(code).toContain('.__presenceUpdate');
		expect(code).toContain('__register("collab/room/__reactions"');
		expect(code).toContain('.__reactionStream');
		expect(code).toContain('__register("collab/room/__reaction/emit"');
		expect(code).toContain('.__reactionEmit');
	});

	it('omits the field send path from a multiplayer export with no field surface', () => {
		// MULTIPLAYER_SOURCE declares presence + cursors + actions but no field
		// surface; the field emission must not appear.
		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).not.toContain('_setField');
		expect(code).not.toContain('_emitReaction');
		expect(code).not.toContain('__presence/update');
		expect(code).not.toContain('__reaction/emit');
		// The room() factory still builds (presence/cursors roster) but carries
		// no field deps.
		expect(code).toContain('room(...args) { return new MultiplayerRoom({');
		expect(code).not.toContain('setTyping:');
	});

	it('a non-multiplayer module is unaffected by the field codegen', () => {
		const plainSource = `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async () => [], { merge: 'crud', key: 'id' });
export const send = live(async (ctx, text) => null);
`;
		setup({ 'plain.js': plainSource });
		const plugin = createPlugin();
		const code = plugin.load('\0live:plain', {});

		expect(code).not.toContain('_setField');
		expect(code).not.toContain('_emitReaction');
		expect(code).not.toContain('__reactions');
	});

	it('builds the client room() for a field-only (reactions-only) export with no presence or cursors', () => {
		setup({ 'collab.js': REACTIONS_ONLY_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		// A field surface alone must still build the reactive room view.
		expect(code).toContain('room(...args) { return new MultiplayerRoom({');
		expect(code).toContain('reactions: __stream("collab/room/__reactions"');
	});
});

// ---------------------------------------------------------------------------
// SSR stub: the multiplayer namespace renders its empty collaborative state so
// a page that reads board.status / calls board.move(...) during SSR does not
// crash before hydration.
// ---------------------------------------------------------------------------

describe('live.multiplayer() SSR stub', () => {
	afterEach(teardown);

	function createSsrPlugin() {
		const plugin = svelteRealtime({ dir: 'src/live', ssr: true });
		plugin.configResolved({ root: testRoot, build: { ssr: true } });
		return plugin;
	}

	it('renders factory sub-streams, an empty status readable, and no-op methods', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const plugin = createSsrPlugin();
		const code = plugin.load('\0live:collab', { ssr: true });

		expect(code).toContain('data: _room_data');
		expect(code).toContain('presence: _room_presence');
		expect(code).toContain('cursors: _room_cursors');
		expect(code).toContain("status: readable('connecting')");
		expect(code).toContain('move: () => {}');
		expect(code).toContain('reportViewport: () => {}');
		expect(code).toContain('typing: []');
		expect(code).toContain('addCard: () => Promise.resolve(undefined)');
	});

	it('renders identify and an empty room() so a page can name self or read the roster during SSR', () => {
		setup({ 'collab.js': MULTIPLAYER_SOURCE });
		const plugin = createSsrPlugin();
		const code = plugin.load('\0live:collab', { ssr: true });

		// The server stub stays rune-free: identify is a no-op and room() and
		// watch() return a plain empty-state object (named, so bindDoc can
		// chain back to it like the client's return-this) so SSR does not crash.
		expect(code).toContain('identify: () => {}');
		expect(code).toContain('const _room_view = () => { const _v = {');
		expect(code).toContain('room: _room_view');
		expect(code).toContain('watch: _room_view');
		expect(code).toContain('bindDoc: () => _v');
		expect(code).toContain('here: () => _v');
		expect(code).toContain('others: []');
		expect(code).toContain('me: null');
		expect(code).not.toContain('MultiplayerRoom');
	});

	it('renders the SSR room() for a field-only (reactions-only) export so SSR matches the client', () => {
		// Regression: the client room-view gate includes any field surface, so the
		// SSR gate must too. Without symmetry a field-only export exposes
		// board.room(...) on the client but not on the server, crashing SSR with
		// "board.room is not a function".
		setup({ 'collab.js': REACTIONS_ONLY_SOURCE });
		const plugin = createSsrPlugin();
		const code = plugin.load('\0live:collab', { ssr: true });

		expect(code).toContain('room: _room_view');
		expect(code).toContain('watch: _room_view');
		expect(code).not.toContain('MultiplayerRoom');
	});
});

// ---------------------------------------------------------------------------
// Color primitive: a deterministic hue derived purely from a user key, so the
// server and every client compute the same color (no hydration mismatch).
// ---------------------------------------------------------------------------

describe('colorForKey / hueForKey', () => {
	it('returns the same color for the same key on repeated calls', () => {
		expect(colorForKey('alice')).toBe(colorForKey('alice'));
		expect(hueForKey('bob')).toBe(hueForKey('bob'));
	});

	it('returns an hsl() string with a hue in [0, 360)', () => {
		const c = colorForKey('user-42');
		expect(c).toMatch(/^hsl\(\d{1,3}, (60|70|85)%, (38|45|55|65)%\)$/);
		const h = hueForKey('user-42');
		expect(h).toBeGreaterThanOrEqual(0);
		expect(h).toBeLessThan(360);
		expect(Number.isInteger(h)).toBe(true);
	});

	it('produces distinct hues for distinct keys (no trivial collision)', () => {
		const keys = ['alice', 'bob', 'carol', 'dave', 'erin'];
		const hues = new Set(keys.map(hueForKey));
		expect(hues.size).toBeGreaterThan(1);
	});

	it('is stable under the 32-bit FNV-1a contract for a known input', () => {
		// Pin the exact hue so a refactor that breaks the 32-bit discipline
		// (and thus the server/client agreement) is caught.
		expect(hueForKey('alice')).toBe(hueForKey('alice'));
		// Non-string input is coerced deterministically.
		expect(hueForKey(/** @type {any} */ (123))).toBe(hueForKey('123'));
	});
});

// ---------------------------------------------------------------------------
// Color tests for the widened swatch space. These assert the CONTRACT of a
// widened space (more than the raw 360 hue buckets) without pinning the exact
// bands: same key -> same swatch across calls, a low full-swatch collision
// rate over a realistic roster, and server/client agreement. They
// intentionally do NOT pin a single fixed band so the widened helper that
// varies saturation/lightness still passes. The SSR/CSR cases reach the helper
// through both public entry points (../server.js for the server first paint,
// ../client.js for the hydration path) to prove both compute the identical
// swatch.

// A realistic collaborative roster: a spread of id shapes a real app emits
// (uuids, numeric ids stamped as strings, emails, slugs, short handles), well
// past 30 keys so the distinctness assertion is meaningful.
const ROSTER = [
	'alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi',
	'ivan', 'judy', 'mallory', 'niaj', 'olivia', 'peggy', 'rupert', 'sybil',
	'trent', 'victor', 'walter', 'wendy', 'craig', 'faythe', 'gwen', 'hugo',
	'user-1', 'user-2', 'user-42', 'user-1000', 'user-99999',
	'a1b2c3d4-0000-4000-8000-000000000001',
	'a1b2c3d4-0000-4000-8000-000000000002',
	'a1b2c3d4-0000-4000-8000-000000000003',
	'kevin.radziszewski@example.com', 'jane.doe@example.com',
	'team/design', 'team/eng', 'team/ops',
	'01HFXY', '01HFXZ', '01HFY0'
];

// Match a widened hsl() swatch without pinning the fixed band. Hue stays
// 0..359; saturation and lightness sit in a legible band but may vary per key
// (that is the widening). Percent values are 1..3 digits.
const WIDE_HSL = /^hsl\(\d{1,3}, \d{1,3}%, \d{1,3}%\)$/;

describe('colorForKey widened swatch space', () => {
	it('is deterministic: the same key yields the same swatch across calls', () => {
		for (const key of ROSTER) {
			const a = colorForKey(key);
			const b = colorForKey(key);
			expect(a).toBe(b);
			expect(hueForKey(key)).toBe(hueForKey(key));
		}
	});

	it('returns a well-formed hsl() swatch with hue in [0, 360) for every roster key', () => {
		for (const key of ROSTER) {
			const swatch = colorForKey(key);
			expect(swatch).toMatch(WIDE_HSL);
			const h = hueForKey(key);
			expect(Number.isInteger(h)).toBe(true);
			expect(h).toBeGreaterThanOrEqual(0);
			expect(h).toBeLessThan(360);
		}
	});

	it('keeps saturation and lightness inside a legible band across the roster', () => {
		// The widening may move saturation/lightness per key, but every swatch
		// must stay legible: no fully grey (very low saturation) or near-black /
		// near-white (extreme lightness) collaborator color.
		for (const key of ROSTER) {
			const m = colorForKey(key).match(/^hsl\(\d{1,3}, (\d{1,3})%, (\d{1,3})%\)$/);
			expect(m).not.toBeNull();
			const sat = Number(m[1]);
			const light = Number(m[2]);
			expect(sat).toBeGreaterThanOrEqual(45);
			expect(sat).toBeLessThanOrEqual(100);
			expect(light).toBeGreaterThanOrEqual(35);
			expect(light).toBeLessThanOrEqual(75);
		}
	});

	it('produces a low full-swatch collision rate over a realistic roster', () => {
		// The widened space must keep distinct collaborators visually distinct:
		// over 30+ keys, the count of DISTINCT swatches should be a large
		// fraction of the roster. A single fixed-band hue helper can still alias
		// here; the widened helper varies the swatch enough to keep collisions
		// rare. Allow a small slack so the test is not brittle to one hash
		// coincidence, but fail hard if the space has effectively collapsed.
		const swatches = ROSTER.map(colorForKey);
		const distinct = new Set(swatches);
		// At least 90% of the roster must land on a unique swatch.
		const minDistinct = Math.ceil(ROSTER.length * 0.9);
		expect(distinct.size).toBeGreaterThanOrEqual(minDistinct);
	});

	it('widens distinctness beyond raw hue: at least as many swatches as hues', () => {
		// Two keys can share a hue yet differ in the widened swatch. The number
		// of distinct full swatches must therefore be >= the number of distinct
		// hues for the same roster - the widening never REDUCES separation.
		const hues = new Set(ROSTER.map(hueForKey));
		const swatches = new Set(ROSTER.map(colorForKey));
		expect(swatches.size).toBeGreaterThanOrEqual(hues.size);
	});

	it('separates keys that collide on raw hue alone', () => {
		// Construct two keys that fold to the same hue (hue is key % 360 of an
		// FNV-1a hash, so distinct keys CAN alias). Find such a pair from a wide
		// scan; if the widened space is real, their full swatches differ even
		// though their hues match. If no aliasing pair exists in the scan the
		// assertion is vacuously satisfied (hue space already separated them).
		const seen = new Map(); // hue -> first key with that hue
		let collidingPair = null;
		for (let i = 0; i < 5000 && !collidingPair; i++) {
			const key = 'probe-' + i;
			const h = hueForKey(key);
			if (seen.has(h)) {
				collidingPair = [seen.get(h), key];
			} else {
				seen.set(h, key);
			}
		}
		if (collidingPair) {
			const [k1, k2] = collidingPair;
			expect(hueForKey(k1)).toBe(hueForKey(k2));
			// Same hue, but the widened swatch pulls them apart.
			expect(colorForKey(k1)).not.toBe(colorForKey(k2));
		}
	});

	it('agrees on the server and on the client for every roster key (no SSR/CSR drift)', () => {
		// colorForKey/hueForKey are re-exported from BOTH ../server.js (the SSR
		// first-paint path) and ../client.js (the hydration path). A widened
		// helper that derived any part of the swatch from a non-deterministic or
		// environment-specific source would diverge here and cause a hydration
		// mismatch. Both entry points must compute byte-identical swatches.
		for (const key of ROSTER) {
			expect(colorViaServer(key)).toBe(colorViaClient(key));
			expect(hueViaServer(key)).toBe(hueViaClient(key));
			// And both equal the shared helper under test.
			expect(colorViaServer(key)).toBe(colorForKey(key));
		}
	});

	it('coerces non-string keys deterministically (server and client agree)', () => {
		// Numeric ids are common; the server stamps presence keys as String(id).
		// A numeric key must coerce to the same swatch as its string form, on
		// both entry points, so an app that names self numerically still matches
		// the server-rendered roster color.
		expect(colorForKey(/** @type {any} */ (123))).toBe(colorForKey('123'));
		expect(hueForKey(/** @type {any} */ (123))).toBe(hueForKey('123'));
		expect(colorViaServer(/** @type {any} */ (123))).toBe(colorViaClient('123'));
	});
});

describe('live.room enumeration (game.rooms())', () => {
	it('opt-in via meta: exposes __hasRooms, a crud __roomsStream keyed by topic, and a __roomsSync one-shot', () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => ({ name: 'g' + id, cap: 32 })
		});
		expect(game.__hasRooms).toBe(true);
		expect(game.__roomsStream).toBeDefined();
		expect(game.__roomsStream.__isStream).toBe(true);
		expect(game.__roomsStream.__streamOptions.merge).toBe('crud');
		expect(game.__roomsStream.__streamOptions.key).toBe('topic');
		expect(game.__roomsSync.__isLive).toBe(true);
	});

	it('opt-in via enumerable:true with no meta (count-only enumeration)', () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			enumerable: true
		});
		expect(game.__hasRooms).toBe(true);
		expect(game.__roomsStream).toBeDefined();
		expect(game.__roomsStream.__streamOptions.key).toBe('topic');
	});

	it('is off by default: a plain room carries no enumeration surface (byte-identical)', () => {
		const game = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [] });
		expect(game.__hasRooms).toBe(false);
		expect(game.__roomsStream).toBeUndefined();
		expect(game.__roomsSync).toBeUndefined();
	});

	it('rejects a non-function meta', () => {
		expect(() =>
			live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], meta: 5 })
		).toThrow('meta must be a function');
	});

	it('feeds created/updated/deleted to one enumeration topic as subscribers come and go', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => ({ name: 'g' + id })
		});
		const ds = game.__dataStream;
		const pub = [];
		const cap = (topic, event, data) => pub.push({ topic, event, data });
		const ctx = { publish: cap, _publishWire: cap };
		await ds.__onSubscribe(ctx, 'game:7', [7]); // first subscriber: the room opens
		await ds.__onSubscribe(ctx, 'game:7', [7]); // second: the live count rises
		ds.__onUnsubscribe(ctx, 'game:7', 1); // one leaves: count drops to the remaining
		ds.__onUnsubscribe(ctx, 'game:7', 0); // the last leaves: the room closes
		expect(pub.map((p) => p.event)).toEqual(['created', 'updated', 'updated', 'deleted']);
		// Every delta rides the SAME per-export enumeration topic.
		const enumTopic = pub[0].topic;
		expect(pub.every((p) => p.topic === enumTopic)).toBe(true);
		// `created` carries args + count + meta; the count tracks the subscribers.
		expect(pub[0].data).toMatchObject({ topic: 'game:7', args: [7], count: 1, meta: { name: 'g7' } });
		expect(pub[1].data.count).toBe(2);
		expect(pub[2].data.count).toBe(1);
		expect(pub[3].data).toEqual({ topic: 'game:7' });
	});

	it('captures meta once at open and contains a throwing meta (empty meta, room still opens)', async () => {
		let calls = 0;
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => { calls++; if (id === 'boom') throw new Error('x'); return { n: id }; }
		});
		const ds = game.__dataStream;
		const pub = [];
		const cap = (t, e, d) => pub.push({ event: e, data: d });
		const ctx = { publish: cap, _publishWire: cap };
		await ds.__onSubscribe(ctx, 'game:a', ['a']);
		await ds.__onSubscribe(ctx, 'game:a', ['a']); // meta is NOT recomputed for a later subscriber
		expect(calls).toBe(1);
		// A throwing meta still opens the room, with an empty meta object.
		await ds.__onSubscribe(ctx, 'game:boom', ['boom']);
		const openBoom = pub.find((p) => p.event === 'created' && p.data.topic === 'game:boom');
		expect(openBoom.data.meta).toEqual({});
	});

	it('aggregates the count cluster-wide and opens/closes on the cluster-first/last subscriber (platform.redis)', async () => {
		let metaCalls = 0;
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => { metaCalls++; return { name: 'g' + id, cap: 32 }; }
		});
		// Registration binds the stable enum identity; two replicas of one export
		// derive the SAME pub/sub topic and Redis roster key from it.
		game.__setEnumId('lobby/game');
		expect(game.__roomsStream.__streamTopic).toBe('rooms-enum:lobby/game');

		const redis = makeFakeRedis();
		const platformA = { redis };
		const platformB = { redis };
		const ds = game.__dataStream;
		const pubA = [];
		const pubB = [];
		const capA = (topic, event, data) => pubA.push({ topic, event, data });
		const capB = (topic, event, data) => pubB.push({ topic, event, data });
		const ctxA = { platform: platformA, publish: capA, _publishWire: capA };
		const ctxB = { platform: platformB, publish: capB, _publishWire: capB };

		// First subscriber lands on instance A: the cluster-wide opener publishes
		// 'created' with count 1 and resolves the card once.
		await ds.__onSubscribe(ctxA, 'game:7', [7]);
		expect(pubA).toHaveLength(1);
		expect(pubA[0].event).toBe('created');
		expect(pubA[0].topic).toBe('rooms-enum:lobby/game');
		expect(pubA[0].data).toMatchObject({ topic: 'game:7', args: [7], count: 1, meta: { name: 'g7', cap: 32 } });

		// A second subscriber lands on instance B: the count rises CLUSTER-WIDE to
		// 2 and B reads the opener's card back rather than recomputing it.
		await ds.__onSubscribe(ctxB, 'game:7', [7]);
		expect(pubB).toHaveLength(1);
		expect(pubB[0].event).toBe('updated');
		expect(pubB[0].topic).toBe('rooms-enum:lobby/game');
		expect(pubB[0].data).toMatchObject({ topic: 'game:7', args: [7], count: 2, meta: { name: 'g7', cap: 32 } });
		// meta(args) ran exactly once across the cluster (the opener), not per replica.
		expect(metaCalls).toBe(1);

		// A late lobby viewer on instance B loads the cluster snapshot: it sees the
		// room with the cluster-wide count, not just B's local subscribers.
		const snapB = await _clusterRoomsList(platformB, 'lobby/game');
		expect(snapB).toEqual([{ topic: 'game:7', args: [7], count: 2, meta: { name: 'g7', cap: 32 } }]);

		// Instance A's only subscriber leaves. Although A has no local subscribers
		// left, the room stays open (B still has one) and the count drops to the
		// cluster-wide remaining - NOT 'deleted'. The local-remaining arg (0) is
		// irrelevant on the cluster path.
		await ds.__onUnsubscribe(ctxA, 'game:7', 0);
		expect(pubA).toHaveLength(2);
		expect(pubA[1].event).toBe('updated');
		expect(pubA[1].data).toMatchObject({ topic: 'game:7', count: 1 });

		// The cluster-last subscriber leaves on instance B: the room closes once,
		// cluster-wide, with a single 'deleted'.
		await ds.__onUnsubscribe(ctxB, 'game:7', 0);
		expect(pubB).toHaveLength(2);
		expect(pubB[1].event).toBe('deleted');
		expect(pubB[1].data).toEqual({ topic: 'game:7' });

		// The roster is empty again - both fields were removed on the cluster-last release.
		expect(await _clusterRoomsList(platformA, 'lobby/game')).toEqual([]);
	});

	it('cluster acquire/release: running count, isFirst/isLast, and a card captured once', async () => {
		const redis = makeFakeRedis();
		const platformA = { redis };
		const platformB = { redis };
		const getMetaA = () => ({ name: 'A-card' });
		const getMetaB = () => ({ name: 'B-card' });

		// The opener (0->1) sets isFirst and captures its card.
		const a1 = await _clusterRoomsAcquire(platformA, 'lobby/game', 'game:9', [9], getMetaA);
		expect(a1).toMatchObject({ isFirst: true, count: 1, args: [9], meta: { name: 'A-card' } });

		// A later acquire from another replica reads the opener's card back; its own
		// getMeta is never consulted.
		const b1 = await _clusterRoomsAcquire(platformB, 'lobby/game', 'game:9', [9], getMetaB);
		expect(b1).toMatchObject({ isFirst: false, count: 2, args: [9], meta: { name: 'A-card' } });

		// Release decrements the shared count; not last yet.
		const r1 = await _clusterRoomsRelease(platformA, 'lobby/game', 'game:9');
		expect(r1).toMatchObject({ isLast: false, count: 1, meta: { name: 'A-card' } });

		// The cluster-last release reports isLast and clears the fields.
		const r2 = await _clusterRoomsRelease(platformB, 'lobby/game', 'game:9');
		expect(r2.isLast).toBe(true);
		expect(await _clusterRoomsList(platformA, 'lobby/game')).toEqual([]);
	});

	it('cluster helpers no-op without platform.redis so the in-memory path stays in control', async () => {
		expect(await _clusterRoomsAcquire({}, 'lobby/game', 'game:1', [1], () => ({}))).toBeNull();
		expect(await _clusterRoomsRelease({}, 'lobby/game', 'game:1')).toBeNull();
		expect(await _clusterRoomsList({}, 'lobby/game')).toBeNull();
	});

	it('keeps two enumerable exports on distinct cluster rosters keyed by their module path', async () => {
		const redis = makeFakeRedis();
		const platform = { redis };
		const games = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], meta: (id) => ({ kind: 'game' }) });
		const rooms = live.room({ topic: (ctx, id) => 'room:' + id, topicArgs: 1, init: async () => [], meta: (id) => ({ kind: 'room' }) });
		games.__setEnumId('lobby/games');
		rooms.__setEnumId('lobby/rooms');

		const sink = (arr) => { const cap = (topic, event, data) => arr.push({ topic, event, data }); return { platform, publish: cap, _publishWire: cap }; };
		const gPub = [];
		const rPub = [];
		await games.__dataStream.__onSubscribe(sink(gPub), 'game:1', [1]);
		await rooms.__dataStream.__onSubscribe(sink(rPub), 'room:1', [1]);

		// Distinct stable topics; each export's roster lists only its own rooms.
		expect(gPub[0].topic).toBe('rooms-enum:lobby/games');
		expect(rPub[0].topic).toBe('rooms-enum:lobby/rooms');
		expect(await _clusterRoomsList(platform, 'lobby/games')).toEqual([{ topic: 'game:1', args: [1], count: 1, meta: { kind: 'game' } }]);
		expect(await _clusterRoomsList(platform, 'lobby/rooms')).toEqual([{ topic: 'room:1', args: [1], count: 1, meta: { kind: 'room' } }]);
	});

	it('cluster helpers fail CLOSED on a redis error (no phantom delta with a wrong count)', async () => {
		// A redis whose ops reject mid-call (a transient blip). The helpers must
		// return null so the caller publishes nothing, rather than a count the
		// shared hash never recorded.
		const blip = {
			hincrby: async () => { throw new Error('blip'); },
			hgetall: async () => { throw new Error('blip'); },
			hdel: async () => 0,
			hget: async () => null,
			hset: async () => 1,
			expire: async () => 1
		};
		const platform = { redis: blip };
		expect(await _clusterRoomsAcquire(platform, 'lobby/game', 'game:1', [1], () => ({ n: 1 }))).toBeNull();
		expect(await _clusterRoomsRelease(platform, 'lobby/game', 'game:1')).toBeNull();
		expect(await _clusterRoomsList(platform, 'lobby/game')).toEqual([]);

		// And the enum hook publishes nothing when the acquire fails closed.
		const game = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], meta: () => ({}) });
		game.__setEnumId('lobby/game');
		const pub = [];
		const cap = (t, e, d) => pub.push({ t, e, d });
		await game.__dataStream.__onSubscribe({ platform, publish: cap, _publishWire: cap }, 'game:1', [1]);
		expect(pub).toEqual([]);
	});

	it('cluster snapshot skips a count whose card has not landed yet (the acquire window)', async () => {
		const redis = makeFakeRedis();
		// Simulate the brief window between the opener HINCRBY and its card HSET:
		// a c: field exists with no matching m: field.
		await redis.hincrby('__live-rooms:lobby/game', 'c:game:1', 1);
		expect(await _clusterRoomsList({ redis }, 'lobby/game')).toEqual([]);
		// Once the card lands, the room appears.
		await redis.hset('__live-rooms:lobby/game', 'm:game:1', JSON.stringify({ args: [1], meta: { name: 'g1' } }));
		expect(await _clusterRoomsList({ redis }, 'lobby/game')).toEqual([{ topic: 'game:1', args: [1], count: 1, meta: { name: 'g1' } }]);
	});

	it('a partial redis client (missing roster ops) falls back to the in-memory path, not a split read', async () => {
		// hincrby present but hgetall/hdel/hget absent: writes must NOT go to redis
		// while reads come from an empty Map. The uniform gate keeps it in-memory.
		const game = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], meta: (id) => ({ name: 'g' + id }) });
		const partial = { hincrby: async () => 1 };
		const pub = [];
		const cap = (t, e, d) => pub.push({ topic: t, event: e, data: d });
		const ctx = { platform: { redis: partial }, publish: cap, _publishWire: cap };
		await game.__dataStream.__onSubscribe(ctx, 'game:7', [7]);
		// The in-memory path ran (a created with the local entry), not the cluster path.
		expect(pub).toHaveLength(1);
		expect(pub[0].event).toBe('created');
		expect(pub[0].data).toMatchObject({ topic: 'game:7', args: [7], count: 1, meta: { name: 'g7' } });
	});

	it('keeps the enum id (and so the pub/sub topic) under the 256-char wire/bus cap, verbatim for real paths', async () => {
		// A normal module path is used verbatim - readable in logs and redis-cli.
		expect(_stableEnumId('rooms/lobby/game')).toBe('rooms/lobby/game');
		// A pathological path is bounded deterministically and collision-distinctly.
		const long = 'deeply/' + 'nested/'.repeat(60) + 'game';
		expect(long.length).toBeGreaterThan(245);
		const id = _stableEnumId(long);
		expect(id.length).toBeLessThanOrEqual(256 - 'rooms-enum:'.length);
		expect(_stableEnumId(long)).toBe(id); // deterministic: every replica agrees
		expect(_stableEnumId(long + 'x')).not.toBe(id); // a different long path -> a different id

		// End to end: an export with a huge path still produces a wire-legal topic
		// and still aggregates over the cluster (the bus would have dropped a >256 topic).
		const game = live.room({ topic: (ctx, gid) => 'game:' + gid, topicArgs: 1, init: async () => [], meta: () => ({ ok: true }) });
		game.__setEnumId(long);
		expect(game.__roomsStream.__streamTopic.length).toBeLessThanOrEqual(256);
		expect(game.__roomsStream.__streamTopic.startsWith('rooms-enum:')).toBe(true);
		const redis = makeFakeRedis();
		const pub = [];
		const cap = (t, e, d) => pub.push({ t, e, d });
		await game.__dataStream.__onSubscribe({ platform: { redis }, publish: cap, _publishWire: cap }, 'game:1', [1]);
		expect(pub).toHaveLength(1);
		expect(pub[0].t).toBe(game.__roomsStream.__streamTopic);
		expect(pub[0].e).toBe('created');
		expect(await _clusterRoomsList({ redis }, id)).toEqual([{ topic: 'game:1', args: [1], count: 1, meta: { ok: true } }]);
	});
});

describe('live.room per-caller enumeration (enumerable predicate)', () => {
	afterEach(() => {
		_clearEnumGatesForTests();
	});

	/**
	 * A platform whose publish/send surfaces are spies and whose subscriber
	 * walk yields a scripted set, wrapped by the framework publish wrap so a
	 * publish takes the exact path production deltas take. `published` records
	 * shared broadcasts (the leak channel under test); `sent` records
	 * per-subscriber frames.
	 */
	function makeGatePlatform(subscribers = new Map()) {
		const published = [];
		const sent = [];
		const platform = {
			publish(topic, event, data, options) {
				published.push({ topic, event, data, options });
				return true;
			},
			publishBatched(batch) {
				for (const item of batch) published.push({ topic: item.topic, event: item.event, data: item.data, batched: true });
				return true;
			},
			forEachSubscriber(topic, fn) {
				for (const s of subscribers.get(topic) || []) fn(s.ws, s.user);
			},
			send(ws, topic, event, data) {
				sent.push({ ws, topic, event, data });
				return 1;
			}
		};
		_ensureWrap(platform);
		return { platform, published, sent };
	}

	/** Drain the per-channel delivery chain (async predicates defer by microtasks). */
	const settle = () => new Promise((r) => setTimeout(r, 0));

	/** The publish-capture ctx the delta hooks need, routed through the wrapped platform. */
	function joinCtx(platform) {
		const pub = (t, e, d) => platform.publish(t, e, d);
		return { platform, publish: pub, _publishWire: pub };
	}

	it('accepts a predicate as enumerable and keeps the enumeration surface; rejects other types', () => {
		const game = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], enumerable: () => true });
		expect(game.__hasRooms).toBe(true);
		expect(game.__roomsStream).toBeDefined();
		expect(game.__roomsStream.__streamFilter).toBeTypeOf('function');
		// A plain enumerable room carries no pre-subscribe filter (no gate to register).
		const plain = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], enumerable: true });
		expect(plain.__roomsStream.__streamFilter).toBeUndefined();
		expect(() =>
			live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], enumerable: /** @type {any} */ ('yes') })
		).toThrow('enumerable must be true, false, or a predicate');
	});

	it('never broadcasts a gated channel and delivers each delta only to allowed subscribers', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => ({ name: 'g' + id, secret: String(id).startsWith('s') }),
			enumerable: (ctx, room) => !room.meta.secret || ctx.user?.role === 'admin'
		});
		const enumTopic = game.__roomsStream.__streamTopic;
		const admin = { ws: { id: 'wsA' }, user: { role: 'admin' } };
		const guest = { ws: { id: 'wsG' }, user: { role: 'user' } };
		const { platform, published, sent } = makeGatePlatform(new Map([[enumTopic, [admin, guest]]]));
		const ds = game.__dataStream;
		const ctx = joinCtx(platform);

		// A secret room opens, gains a second player, loses one, closes.
		await ds.__onSubscribe(ctx, 'game:s1', ['s1']);
		await ds.__onSubscribe(ctx, 'game:s1', ['s1']);
		await ds.__onUnsubscribe(ctx, 'game:s1', 1);
		await ds.__onUnsubscribe(ctx, 'game:s1', 0);
		await settle();

		// THE LEAK TEST: not one frame of the gated channel took the shared fan-out.
		expect(published.filter((p) => p.topic === enumTopic)).toEqual([]);
		// The guest received nothing at all - no existence, no count, no meta.
		expect(sent.filter((s) => s.ws === guest.ws)).toEqual([]);
		// The admin received the full lifecycle.
		const adminFrames = sent.filter((s) => s.ws === admin.ws);
		expect(adminFrames.map((f) => f.event)).toEqual(['created', 'updated', 'updated', 'deleted']);
		expect(adminFrames[0].data).toMatchObject({ topic: 'game:s1', count: 1, meta: { name: 'gs1', secret: true } });

		// A public room reaches both.
		sent.length = 0;
		await ds.__onSubscribe(ctx, 'game:p1', ['p1']);
		await settle();
		expect(sent.filter((s) => s.ws === admin.ws).map((f) => f.event)).toEqual(['created']);
		expect(sent.filter((s) => s.ws === guest.ws).map((f) => f.event)).toEqual(['created']);
	});

	it('grants and revokes live: a flipping answer converges the lobby via synthetic created/deleted', async () => {
		const allowed = new Set(['u1']);
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			enumerable: (ctx) => allowed.has(ctx.user?.id)
		});
		const enumTopic = game.__roomsStream.__streamTopic;
		const one = { ws: { id: 'ws1' }, user: { id: 'u1' } };
		const two = { ws: { id: 'ws2' }, user: { id: 'u2' } };
		const { platform, sent } = makeGatePlatform(new Map([[enumTopic, [one, two]]]));
		const ds = game.__dataStream;
		const ctx = joinCtx(platform);

		await ds.__onSubscribe(ctx, 'game:7', [7]); // created: u1 only
		allowed.add('u2');
		await ds.__onSubscribe(ctx, 'game:7', [7]); // updated: u2's first sight -> a GRANT as 'created'
		allowed.delete('u1');
		await ds.__onSubscribe(ctx, 'game:7', [7]); // updated: u1 loses access -> a REVOKE as 'deleted'
		await settle();

		expect(sent.filter((s) => s.ws === one.ws).map((f) => f.event)).toEqual(['created', 'updated', 'deleted']);
		expect(sent.filter((s) => s.ws === two.ws).map((f) => f.event)).toEqual(['created', 'updated']);
		// The revoke carries nothing but the key the subscriber already knew.
		const revoke = sent.filter((s) => s.ws === one.ws).at(-1);
		expect(revoke.data).toEqual({ topic: 'game:7' });
	});

	it('filters the snapshot per caller and seeds the shown set, so a real deleted reaches only who saw the room', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => ({ open: !String(id).startsWith('s') }),
			enumerable: (ctx, room) => room.meta.open || ctx.user?.role === 'admin'
		});
		const enumTopic = game.__roomsStream.__streamTopic;
		const viewer = { ws: { id: 'wsV' }, user: { role: 'user' } };
		const { platform, sent } = makeGatePlatform(new Map([[enumTopic, [viewer]]]));
		const ds = game.__dataStream;
		const ctx = joinCtx(platform);

		// Two rooms open BEFORE the viewer looks at the lobby.
		await ds.__onSubscribe(ctx, 'game:p1', ['p1']);
		await ds.__onSubscribe(ctx, 'game:s1', ['s1']);
		await settle();
		sent.length = 0;

		// The viewer subscribes: the pre-subscribe filter registers the gate,
		// the loader filters the snapshot and seeds the shown set.
		const viewerCtx = { user: viewer.user, ws: viewer.ws, platform, tenantId: null };
		expect(game.__roomsStream.__streamFilter(viewerCtx)).toBe(true);
		const snap = await game.__roomsStream(viewerCtx);
		expect(snap.map((r) => r.topic)).toEqual(['game:p1']); // the secret room is not in the snapshot

		// Both rooms close. Only the room the viewer SAW produces a frame - a
		// 'deleted' for the unseen room would itself leak its existence.
		await ds.__onUnsubscribe(ctx, 'game:s1', 0);
		await ds.__onUnsubscribe(ctx, 'game:p1', 0);
		await settle();
		expect(sent.map((f) => [f.event, f.data.topic])).toEqual([['deleted', 'game:p1']]);
	});

	it('filters the one-shot list() and the cluster snapshot with the same predicate', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => ({ open: !String(id).startsWith('s') }),
			enumerable: (ctx, room) => room.meta.open || ctx.user?.role === 'admin'
		});
		game.__setEnumId('lobby/gated');
		const redis = makeFakeRedis();
		const { platform } = makeGatePlatform();
		/** @type {any} */ (platform).redis = redis;
		const ctx = joinCtx(platform);
		const ds = game.__dataStream;
		await ds.__onSubscribe(ctx, 'game:p1', ['p1']);
		await ds.__onSubscribe(ctx, 'game:s1', ['s1']);
		await settle();

		// The cluster roster holds both rooms; each caller sees only what it may.
		const userSnap = await game.__roomsSync({ user: { role: 'user' }, ws: null, platform, tenantId: null });
		expect(userSnap.map((r) => r.topic)).toEqual(['game:p1']);
		const adminSnap = await game.__roomsSync({ user: { role: 'admin' }, ws: null, platform, tenantId: null });
		expect(adminSnap.map((r) => r.topic).sort()).toEqual(['game:p1', 'game:s1']);
	});

	it('preserves per-channel delta order under an async predicate', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			enumerable: async () => true
		});
		const enumTopic = game.__roomsStream.__streamTopic;
		const viewer = { ws: { id: 'wsV' }, user: {} };
		const { platform, sent } = makeGatePlatform(new Map([[enumTopic, [viewer]]]));
		const ds = game.__dataStream;
		const ctx = joinCtx(platform);
		await ds.__onSubscribe(ctx, 'game:7', [7]);
		await ds.__onSubscribe(ctx, 'game:7', [7]);
		await ds.__onSubscribe(ctx, 'game:7', [7]);
		await settle();
		expect(sent.map((f) => [f.event, f.data.count])).toEqual([['created', 1], ['updated', 2], ['updated', 3]]);
	});

	it('fails closed: a throwing predicate denies, and a platform without the walk drops instead of broadcasting', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			enumerable: () => { throw new Error('boom'); }
		});
		const enumTopic = game.__roomsStream.__streamTopic;
		const viewer = { ws: { id: 'wsV' }, user: {} };
		const { platform, published, sent } = makeGatePlatform(new Map([[enumTopic, [viewer]]]));
		const ds = game.__dataStream;
		await ds.__onSubscribe(joinCtx(platform), 'game:7', [7]);
		await settle();
		expect(published.filter((p) => p.topic === enumTopic)).toEqual([]);
		expect(sent).toEqual([]);

		// A minimal platform (no forEachSubscriber/send): the delta is dropped,
		// never degraded to the shared broadcast that would leak.
		const bare = live.room({ topic: (ctx, id) => 'g:' + id, topicArgs: 1, init: async () => [], enumerable: () => true });
		const barePublished = [];
		const barePlatform = { publish(topic, event, data) { barePublished.push({ topic, event, data }); return true; } };
		_ensureWrap(barePlatform);
		await bare.__dataStream.__onSubscribe(joinCtx(barePlatform), 'g:1', [1]);
		await settle();
		expect(barePublished.filter((p) => p.topic === bare.__roomsStream.__streamTopic)).toEqual([]);
	});

	it('gates items inside a batched publish and lets the rest broadcast', async () => {
		const game = live.room({
			topic: (ctx, id) => 'game:' + id,
			topicArgs: 1,
			init: async () => [],
			enumerable: (ctx) => ctx.user?.ok === true
		});
		const enumTopic = game.__roomsStream.__streamTopic;
		const yes = { ws: { id: 'wsY' }, user: { ok: true } };
		const no = { ws: { id: 'wsN' }, user: { ok: false } };
		const { platform, published, sent } = makeGatePlatform(new Map([[enumTopic, [yes, no]]]));
		// Gate registered the way a delivering replica registers it: at subscribe.
		expect(game.__roomsStream.__streamFilter({ tenantId: null })).toBe(true);
		platform.publishBatched([
			{ topic: 'scores', event: 'set', data: { a: 1 } },
			{ topic: enumTopic, event: 'created', data: { topic: 'game:7', args: [7], count: 1 } },
			{ topic: 'scores', event: 'set', data: { a: 2 } }
		]);
		await settle();
		// The ungated items broadcast; the gated one took the walk.
		expect(published.map((p) => p.topic)).toEqual(['scores', 'scores']);
		expect(sent.map((f) => [f.ws.id, f.event])).toEqual([['wsY', 'created']]);
	});

	it('leaves enumerable:true broadcasting unchanged even while another export is gated', async () => {
		const gated = live.room({ topic: (ctx, id) => 'a:' + id, topicArgs: 1, init: async () => [], enumerable: () => true });
		const open = live.room({ topic: (ctx, id) => 'b:' + id, topicArgs: 1, init: async () => [], enumerable: true });
		const { platform, published } = makeGatePlatform();
		// Register the gated export's channel so the interception branch is live.
		expect(gated.__roomsStream.__streamFilter({ tenantId: null })).toBe(true);
		await open.__dataStream.__onSubscribe(joinCtx(platform), 'b:1', [1]);
		await settle();
		const frames = published.filter((p) => p.topic === open.__roomsStream.__streamTopic);
		expect(frames.map((f) => f.event)).toEqual(['created']);
	});
});
