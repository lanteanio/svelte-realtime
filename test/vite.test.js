import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, statSync, utimesSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'acorn';
import { get, readable } from 'svelte/store';
import svelteRealtime from '../src/vite.js';
import { renderScaffoldAuthWarningStatement } from '../src/cli-utils.js';

const testRoot = resolve(import.meta.dirname, '__fixtures__');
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
	// Simulate Vite calling configResolved
	plugin.configResolved({
		root: testRoot,
		build: {}
	});
	return plugin;
}

// Evaluate the generated stores without loading server handlers.
function ssrStore(code, name) {
	const declarations = code.split('\n').filter(line => !/^(import |export )/.test(line)).join('\n');
	return new Function('svelteReadable', declarations + '\nreturn _' + name)(readable);
}

// - resolveId ----------------------------------------------------------------

describe('resolveId', () => {
	it('resolves $live/chat to virtual module ID', () => {
		const plugin = createPlugin();
		expect(plugin.resolveId('$live/chat')).toBe('\0live:chat');
	});

	it('resolves $live/rooms/lobby to virtual module ID', () => {
		const plugin = createPlugin();
		expect(plugin.resolveId('$live/rooms/lobby')).toBe('\0live:rooms/lobby');
	});

	it('resolves registry ID for the server (SSR) graph only', () => {
		const plugin = createPlugin();
		// Server graph: resolves (the registry carries the full RPC route map).
		expect(plugin.resolveId('\0live:__registry', undefined, { ssr: true })).toBe('\0live:__registry');
		expect(plugin.resolveId('/@svelte-realtime-registry', undefined, { ssr: true })).toBe('\0live:__registry');
		// Client graph: never resolves - an anonymous HTTP client of a dev
		// server must not fetch the route map.
		expect(plugin.resolveId('\0live:__registry', undefined, { ssr: false })).toBeNull();
		expect(plugin.resolveId('/@svelte-realtime-registry', undefined, { ssr: false })).toBeNull();
		expect(plugin.resolveId('/@svelte-realtime-registry')).toBeNull();
		expect(plugin.resolveId('/@svelte-realtime-server')).toBeNull();
	});

	it('returns null for non-$live imports', () => {
		const plugin = createPlugin();
		expect(plugin.resolveId('svelte')).toBeNull();
		expect(plugin.resolveId('$lib/utils')).toBeNull();
	});
});

// - load (client stubs) ------------------------------------------------------

describe('load (client stubs)', () => {
	afterEach(teardown);

	it('generates __rpc() stubs for live() exports', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const sendMessage = live(async (ctx, text) => {});
export const deleteMessage = live(async (ctx, id) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: false });

		expect(code).toContain("import { __rpc } from 'svelte-realtime/client'");
		expect(code).toContain('export const sendMessage = __rpc("chat/sendMessage")');
		expect(code).toContain('export const deleteMessage = __rpc("chat/deleteMessage")');
	});

	it('generates __rpc() stubs for live.volatile() exports', () => {
		setup({
			'cursors.js': `
import { live } from 'svelte-realtime/server';
export const moveCursor = live.volatile(async (ctx, boardId, pos) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:cursors', { ssr: false });

		expect(code).toContain("import { __rpc } from 'svelte-realtime/client'");
		expect(code).toContain('export const moveCursor = __rpc("cursors/moveCursor")');
	});

	it('generates __stream() stubs for live.stream() exports', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async (ctx) => {}, { merge: 'crud', key: 'id', prepend: true });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: false });

		expect(code).toContain("import { __stream } from 'svelte-realtime/client'");
		expect(code).toContain('export const messages = __stream("chat/messages"');
		expect(code).toContain('"merge":"crud"');
		expect(code).toContain('"key":"id"');
		expect(code).toContain('"prepend":true');
		expect(code).toContain("export { empty } from 'svelte-realtime/client'");
	});

	it('generates a SmoothEntity factory wiring command/sync/center for live.smooth() exports', () => {
		setup({
			'board.js': `
import { live } from 'svelte-realtime/server';
import { apply } from './board.shared.js';
export const shape = live.smooth({ topic: (ctx, id) => 'shape:' + id, apply, initial: { x: 0, y: 0 }, topicArgs: 1 });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:board', { ssr: false });

		expect(code).toContain("import { createSmoothView as $createSmoothView } from 'svelte-realtime/smooth'");
		expect(code).toContain('_command: __rpc("board/shape/__smooth/command")');
		expect(code).toContain('_sync: __rpc("board/shape/__smooth/sync")');
		expect(code).toContain('_center: __rpc("board/shape/__smooth/center")');
		expect(code).toContain('_shoot: __rpc("board/shape/__smooth/shoot")');
		expect(code).toContain('_action: __rpc("board/shape/__smooth/action")');
		expect(code).toContain('const target = { path: "board/shape/__smooth/command", room: args.slice(0, -1) }');
		expect(code).toContain('$createSmoothView($smoothAdapter, $smoothNetwork, shape, target, $smoothStatus, __events');
	});

	it('puts views with a runtime of their own beside the streams of a live file in a build', () => {
		setup({
			'game.js': `
import { live } from 'svelte-realtime/server';
export const add = live(async (ctx, name) => {});
export const items = live.stream('items', async (ctx) => [], { merge: 'crud', key: 'id' });
export const arena = live.smooth({ topic: 'arena', apply: (state) => state, initial: { x: 0 } });
export const board = live.multiplayer({ topic: (ctx, id) => 'board:' + id, init: async () => [], presence: () => ({}), cursors: true });
`
		});
		const plugin = createPlugin();
		plugin.configResolved({ root: testRoot, build: {}, command: 'build' });
		const load = (part) => plugin.load('\0live:game' + part, { ssr: false }).code;
		const [rest, calls, views] = [load(''), load('?calls'), load('?views')];
		expect(rest).toContain('export { add } from "$live/game?calls";\nexport { arena, board } from "$live/game?views";\n');
		expect(rest).toContain('export const items = __stream("game/items"');
		expect(rest).not.toMatch(/smooth|multiplayer|MultiplayerRoom|localKeySource/);
		expect(calls).toContain('export const add = __rpc("game/add")');
		// A view keeps what it shares with the statements beside it.
		expect([...views.matchAll(/^export const (\w+)/gm)].map(([, name]) => name)).toEqual(['arena', 'board']);
		expect(views).toContain("from 'svelte-realtime/smooth';");
		expect(views).toContain('_board_me ??= localKeySource();');
		expect(views).toContain('board.move = MultiplayerRoom.bindRpc(');
		expect(views).not.toContain('"game/items"');
		for (const code of [rest, calls, views]) {
			const [line, names] = /^import \{ ([^}]*) \} from 'svelte-realtime\/client';$/m.exec(code);
			for (const name of names.split(', ')) expect(code.replace(line, ''), name).toContain(name.split(' as ').at(-1));
		}
	});

	it('leaves a live file with views alone as it is', () => {
		setup({ 'arena.js': "import { live } from 'svelte-realtime/server';\nexport const arena = live.smooth({ topic: 'arena', apply: (state) => state, initial: { x: 0 } });\n" });
		const plugin = createPlugin();
		plugin.configResolved({ root: testRoot, build: {}, command: 'build' });
		expect(plugin.load('\0live:arena', { ssr: false })).toContain('export const arena = {');
	});

	it('generates mixed __rpc and __stream stubs', () => {
		setup({
			'items.js': `
import { live } from 'svelte-realtime/server';
export const addItem = live(async (ctx, name) => {});
export const items = live.stream('items', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const served = plugin.load('\0live:items', { ssr: false });
		expect(served).toContain('export const addItem = __rpc("items/addItem")');
		expect(served).toContain('export const items = __stream("items/items"');

		// A build puts the functions in a module of their own.
		plugin.configResolved({ root: testRoot, build: {}, command: 'build' });
		const { code, moduleSideEffects } = plugin.load('\0live:items', { ssr: false });
		expect(moduleSideEffects).toBe(false);
		expect(code).toContain('export { addItem } from "$live/items?calls";');
		expect(code).toContain('export const items = __stream("items/items"');
		expect(code).not.toContain('__rpc("items/addItem")');
		expect(plugin.resolveId('$live/items?calls', '\0live:items', { ssr: false })).toBe('\0live:items?calls');
		expect(plugin.load('\0live:items?calls', { ssr: false }).code).toBe("import { __rpc } from 'svelte-realtime/client';\nexport const addItem = __rpc(\"items/addItem\");\n");
	});

	it('handles nested directories', () => {
		setup({
			'rooms/lobby.js': `
import { live } from 'svelte-realtime/server';
export const join = live(async (ctx) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:rooms/lobby', { ssr: false });

		expect(code).toContain('export const join = __rpc("rooms/lobby/join")');
	});

	it('generates __upload() stubs for live.upload() exports', () => {
		setup({
			'uploads.js': `
import { live } from 'svelte-realtime/server';
export const avatar = live.upload(async (ctx) => 'ok');
export const document = live.upload(async (ctx, name) => ({ name }), { maxSize: 50 * 1024 * 1024 });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:uploads', { ssr: false });

		expect(code).toContain("import { __upload } from 'svelte-realtime/client'");
		expect(code).toContain('export const avatar = __upload("uploads/avatar")');
		expect(code).toContain('export const document = __upload("uploads/document")');
	});

	it('mixes __binaryRpc and __upload in the same module', () => {
		setup({
			'mixed.js': `
import { live } from 'svelte-realtime/server';
export const small = live.binary(async (ctx, buffer) => 'ok');
export const big = live.upload(async (ctx) => 'ok');
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:mixed', { ssr: false });

		expect(code).toContain('export const small = __binaryRpc("mixed/small")');
		expect(code).toContain('export const big = __upload("mixed/big")');
		expect(code).toContain('__binaryRpc');
		expect(code).toContain('__upload');
	});
});

// - client stub HMR self-accept ---------------------------------------------

describe('client stub HMR self-accept', () => {
	afterEach(teardown);

	it('emits import.meta.hot.accept() for live() exports', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: false });

		expect(code).toContain('import.meta.hot');
		expect(code).toContain('import.meta.hot.accept()');
	});

	it('emits import.meta.hot.accept() for live.stream() exports', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: false });

		expect(code).toContain('import.meta.hot.accept()');
	});

	it('emits import.meta.hot.accept() for live.room() exports', () => {
		setup({
			'doc.js': `
import { live } from 'svelte-realtime/server';
export const room = live.room({
  topic: (ctx, id) => 'doc:' + id,
  load: async () => ({ items: [] }),
  presence: true,
  cursors: true
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:doc', { ssr: false });

		expect(code).toContain('import.meta.hot.accept()');
	});

	it('emits import.meta.hot.accept() even when the module has no live exports', () => {
		setup({
			'guard.js': `
import { guard } from 'svelte-realtime/server';
export const _guard = guard((ctx) => !!ctx.user);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:guard', { ssr: false });

		expect(code).toContain('import.meta.hot.accept()');
	});

	it('emits the accept directive after the export statements (so re-evaluation runs them first)', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: false });

		const acceptIdx = code.indexOf('import.meta.hot.accept()');
		const exportIdx = code.indexOf("export const send = __rpc(");
		expect(exportIdx).toBeGreaterThan(-1);
		expect(acceptIdx).toBeGreaterThan(exportIdx);
	});

	it('guards the accept call so the directive is dead code outside dev / Vite', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: false });

		// The accept call must be guarded by the truthy check on import.meta.hot
		// so production builds (where import.meta.hot is undefined) skip it
		// without throwing, and Vite's dead-code elimination strips it from
		// the production bundle entirely.
		expect(code).toMatch(/if\s*\(\s*import\.meta\.hot\s*\)\s*import\.meta\.hot\.accept\(\)/);
	});
});

// - load (SSR) ---------------------------------------------------------------

describe('load (SSR)', () => {
	afterEach(teardown);

	it('re-exports from real server module', () => {
		setup({
			'chat.js': `export const sendMessage = live(async (ctx) => {});`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: true });

		expect(code).toContain('export * from ');
		expect(code).toContain('chat.js');
	});

	it('wraps live.flag exports in a readable stub so $flag works during SSR', () => {
		setup({
			'flags.js': `
import { live } from 'svelte-realtime/server';
export const banner = live.flag('flag:banner', false);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:flags', { ssr: true });

		// The raw server export is a flag handle without .subscribe; SSR must
		// shadow it with a readable (static shape, matching the client stub).
		const banner = ssrStore(code, 'banner');
		expect(get(banner)).toBeUndefined();
		expect(get(banner.hydrate(true))).toBe(true);
		expect(code).toContain('__directCall("flags/banner"');
		expect(code).toContain('export { _banner as banner };');
	});

	it('multiplayer room() stub carries bindDoc returning the view (chainable, like the client)', () => {
		setup({
			'editor.js': `
import { live } from 'svelte-realtime/server';
export const editor = live.multiplayer({
	topic: (ctx, id) => 'editor:' + id,
	init: async () => ({}),
	presence: (ctx) => ({ id: ctx.user?.id }),
	selections: 'crdt'
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:editor', { ssr: true });

		// A page calling editor.room(id).bindDoc(doc) at component top level
		// must not crash during SSR; bindDoc chains back to the same view.
		expect(code).toContain('bindDoc: () => _v');
		expect(code).toContain('const _editor_view = () => { const _v = {');
		expect(code).toContain('room: _editor_view');
		expect(code).toContain('watch: _editor_view');
	});
});

// - registry module ----------------------------------------------------------

describe('registry module', () => {
	afterEach(teardown);

	it.each([
		['an empty directory', {}],
		['only inbound webhooks', { 'hooks.js': 'export const inbound = live.webhooks.inbound("charge", {});' }],
		['a single RPC', { 'single.js': 'export const greet = live(() => "hi");' }],
		['multiple kinds and repeated registrations', {
			'chat.js': `
export const _guard = guard(() => {});
export const messages = live.stream('messages', async () => []);
export const send = live(async () => {});
export const board = live.room({ topic: () => 'board', init: async () => [] });
export const flag = live.flag('enabled', false);
`,
			'jobs.js': `
export const report = live.cron('*/5 * * * *', 'stats', async () => {});
export const total = live.derived(['messages'], () => 1);
export const notify = live.effect(['messages'], () => {});
export const counts = live.aggregate(['messages'], {});
export const outgoing = live.webhooks.outbound({});
`
		}]
	])('imports exactly the registration hooks called for %s', (_, files) => {
		setup(files);
		const code = createPlugin().load('\0live:__registry', { ssr: true });
		const { body } = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
		const imports = body.filter(node => node.type === 'ImportDeclaration' && node.source.value === 'svelte-realtime/server')
			.flatMap(node => node.specifiers.map(specifier => specifier.imported.name));
		const calls = body.filter(node => node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression')
			.map(node => node.expression.callee.name);
		expect(imports.sort()).toEqual([...new Set(calls)].sort());
	});

	it('imports and registers all live exports', () => {
		setup({
			'chat.js': `
import { live, guard } from 'svelte-realtime/server';
export const _guard = guard((ctx) => {});
export const sendMessage = live(async (ctx) => {});
export const messages = live.stream('messages', async (ctx) => []);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain("import { __register, __registerGuard } from 'svelte-realtime/server'");
		expect(code).toContain('__register("chat/sendMessage"');
		expect(code).toContain('__register("chat/messages"');
		expect(code).toContain('__registerGuard("chat"');
	});

	it('asks every module with callable exports for its guard in a build, and no other', () => {
		setup({
			'open.js': "import { live } from 'svelte-realtime/server';\nexport const call = live(() => {});\n",
			'room.js': "import { live } from 'svelte-realtime/server';\nexport const board = live.room({ topic: 'board', init: () => [] });\n",
			'jobs.js': "import { live } from 'svelte-realtime/server';\nexport const tick = live.cron('* * * * *', 'tick', () => 1);\n",
			'helper.js': 'export const pageSize = 20;\n'
		});
		const code = createPlugin().load('\0live:__registry', { ssr: true });
		expect([...code.matchAll(/__registerGuard\("(\w+)"/g)].map(match => match[1])).toEqual(['open', 'room']);
		expect(code).not.toContain('helper.js');
		expect(code.indexOf('__registerGuard("open"')).toBeLessThan(code.indexOf('__register("open/call"'));
	});

	it.each(['public.js', 'nested/public.ts'])('registers public RPC exports on both graphs in %s', (filename) => {
		setup({ [filename]: `
import { live, guard } from 'svelte-realtime/server';
export const _guard = guard(() => {});
export const ordinary = live(async () => 'ordinary');
export const publicValue = live.public(async () => 'public');
` });
		const modulePath = filename.replace(/\.[jt]s$/, '');
		const plugin = createPlugin();
		const client = plugin.load('\0live:' + modulePath, { ssr: false });
		const registry = plugin.load('\0live:__registry', { ssr: true });
		expect(client).toContain('__rpc("' + modulePath + '/publicValue"');
		expect(registry).toContain('__register("' + modulePath + '/publicValue"');
		expect(registry).toContain('m.publicValue');
		expect(registry).toContain('__register("' + modulePath + '/ordinary"');
		expect(registry).toContain('__registerGuard("' + modulePath + '"');
	});

	it('handles multiple modules', () => {
		setup({
			'chat.js': `export const send = live(async () => {});`,
			'admin.js': `export const deleteUser = live(async () => {});`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("admin/deleteUser"');
		expect(code).toContain('__register("chat/send"');
	});

	it('registers the command, sync, center, and shoot handlers for a live.smooth() export', () => {
		setup({
			'board.js': `
import { live } from 'svelte-realtime/server';
import { apply } from './board.shared.js';
export const shape = live.smooth({ topic: (ctx, id) => 'shape:' + id, apply, initial: { x: 0, y: 0 }, topicArgs: 1 });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("board/shape/__smooth/command"');
		expect(code).toContain('__register("board/shape/__smooth/sync"');
		expect(code).toContain('__register("board/shape/__smooth/center"');
		expect(code).toContain('m.shape.__smoothCenter');
		// Regression: the shoot RPC must be registered server-side too, or the
		// client's _shoot.fireAndForget() hits an unregistered path and hitTest
		// onHit never fires (the wire path stays dead while sim tests pass).
		expect(code).toContain('__register("board/shape/__smooth/shoot"');
		expect(code).toContain('m.shape.__smoothShoot');
	});

	it('returns empty comment when no live dir exists', () => {
		teardown();
		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('No live modules found');
	});
});

// - warnings -----------------------------------------------------------------

describe('warnings', () => {
	afterEach(teardown);

	it('warns on empty modules', () => {
		setup({
			'empty.js': `// nothing here`
		});

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.load('\0live:empty', { ssr: false });

		console.warn = origWarn;

		expect(warns.some(w => w.includes('no live() or live.stream() exports'))).toBe(true);
	});

	it('warns on non-live exports', () => {
		setup({
			'mixed.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async () => {});
export const helperFn = () => {};
`
		});

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.load('\0live:mixed', { ssr: false });

		console.warn = origWarn;

		expect(warns.some(w => w.includes("'helperFn'") && w.includes('not wrapped in live()'))).toBe(true);
	});

	describe('no-_guard build-time nudge', () => {
		function captureWarns(fn) {
			const warns = [];
			const orig = console.warn;
			console.warn = (...args) => warns.push(args.join(' '));
			try { fn(); } finally { console.warn = orig; }
			return warns;
		}

		it('warns when a module has live() exports but no _guard', () => {
			setup({
				'open.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, msg) => {});
export const sendBeacon = live(async (ctx, beacon) => {});
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:open', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(true);
			expect(warns.some(w => w.includes('live.public'))).toBe(true);
			expect(warns.some(w => w.includes('realtime-allow-public'))).toBe(true);
		});

		it('does not warn when _guard is exported', () => {
			setup({
				'gated.js': `
import { live, guard } from 'svelte-realtime/server';
export const _guard = guard((ctx) => ctx.user != null);
export const send = live(async (ctx, msg) => {});
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:gated', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(false);
		});

		it.each([
			["import { adminOnly } from './guards.js'; export const _guard = adminOnly;"],
			["export { adminOnly as _guard } from './guards.js';"],
			['const _guard = guard(() => {}); export { _guard };'],
			['export const _guard: (ctx: any) => void = guard(() => {});'],
			["export const _guard = requireRole('admin');"],
			['export const _guard = () => {};'],
			['export function _guard() {}'],
			['export async function _guard() {}'],
			['export let _guard = guard(() => {});'],
			['export const limit = live(() => {}), _guard = guard(() => {});'],
			['class Row { @field name = 1 } export const _guard = guard(() => {});'],
			['export const _guard = guard(() => {}); const later = module { };']
		])('does not warn about a guard written as %s', (source) => {
			setup({ 'gated.ts': `import { live, guard } from 'svelte-realtime/server';\n${source}\nexport const send = live(async () => {});\n` });
			const warns = captureWarns(() => createPlugin().load('\0live:gated', { ssr: false }));
			expect(warns.filter(w => w.includes('but no _guard'))).toEqual([]);
		});

		it.each([
			['const _guard = guard(() => {});'],
			['export type _guard = string;'],
			["export type { Admin as _guard } from './guards.js';"],
			["export { type Admin as _guard } from './guards.js';"],
			['export declare const _guard: () => void;'],
			["export const title = 'export const _guard = guard(() => {})';"],
			['class Row { @field name = 1 } const _guard = guard(() => {});'],
			['class Row { accessor name = 1 } const _guard = guard(() => {});'],
			['const later = module { }; const _guard = guard(() => {});']
		])('warns when the module only mentions a guard, as in %s', (source) => {
			setup({ 'open.ts': `import { live, guard } from 'svelte-realtime/server';\n${source}\nexport const send = live(async () => {});\n` });
			const warns = captureWarns(() => createPlugin().load('\0live:open', { ssr: false }));
			expect(warns.filter(w => w.includes('but no _guard'))).toHaveLength(1);
		});

		it('does not warn when the module uses live.public()', () => {
			setup({
				'public.js': `
import { live } from 'svelte-realtime/server';
export const serverTime = live.public(async () => ({ now: Date.now() }));
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:public', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(false);
		});

		it('does not warn when the module has a // realtime-allow-public comment', () => {
			setup({
				'opted-out.js': `
// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const ping = live(async () => 'pong');
export const echo = live(async (ctx, msg) => msg);
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:opted-out', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(false);
		});

		it('also accepts block-style /* realtime-allow-public */ comments', () => {
			setup({
				'opted-out-block.js': `
/* realtime-allow-public */
import { live } from 'svelte-realtime/server';
export const ping = live(async () => 'pong');
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:opted-out-block', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(false);
		});

		it('does not warn when the module has only live.stream exports', () => {
			// Stream-only modules without a guard get the warning too -
			// streams are still authenticated-but-unauthorized handlers.
			setup({
				'stream-only.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('items:*', async (ctx) => []);
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:stream-only', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(true);
		});

		it('warning names both opt-out paths and the URL', () => {
			setup({
				'verbose.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async () => {});
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:verbose', { ssr: false }));
			const w = warns.find(w => w.includes('but no _guard'));
			expect(w).toBeDefined();
			expect(w).toContain('_guard = guard(');
			expect(w).toContain('Everybody who can connect, signed in or not, may call its functions.');
			expect(w).toContain('live.public(');
			expect(w).toContain('realtime-allow-public');
			expect(w).toContain('https://svti.me/guard');
		});

		it('one public marker suppresses the missing-guard warning for a mixed module', () => {
			// A public marker suppresses the module-level warning, including
			// ordinary live() handlers in the same module.
			setup({
				'mixed.js': `
import { live } from 'svelte-realtime/server';
export const serverTime = live.public(async () => ({ now: Date.now() }));
export const send = live(async (ctx, msg) => {});
`
			});

			const plugin = createPlugin();
			const warns = captureWarns(() => plugin.load('\0live:mixed', { ssr: false }));
			expect(warns.some(w => w.includes('but no _guard'))).toBe(false);
		});

		it('does not warn when every callable export is a guarded live.room or live.multiplayer without a lobby list', () => {
			setup({
				'guarded-room.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
	topic: (ctx, id) => 'board:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user) && ctx.user.active ? true : false
});
export const table = live.room({
	topic: (ctx, id) => 'table:' + id,
	init: async () => [],
	guard: function (ctx) { return Boolean(ctx.user); }
});
`,
				'guarded-multiplayer.js': `
import { live } from 'svelte-realtime/server';
export const canvas = live.multiplayer({
	topic: (ctx, id) => 'canvas:' + id,
	init: async () => [],
	presence: (ctx) => ({ name: ctx.user.name }),
	guard(ctx) { return Boolean(ctx.user); }
});
`,
				'guarded-room-with-server-only.js': `
import { live } from 'svelte-realtime/server';
import { requireMember } from './auth.js';
const config = {
	topic: (ctx, id) => 'room:' + id,
	init: async () => [],
	guard: requireMember,
	enumerable: false
};
export const room = live.room(config);
export const cleanup = live.cron('0 * * * *', async () => {});
export const audit = live.effect('room:*', async () => {});
export const hook = live.webhook(async () => {});
`
			});

			const plugin = createPlugin();
			for (const id of ['\0live:guarded-room', '\0live:guarded-multiplayer', '\0live:guarded-room-with-server-only']) {
				const warns = captureWarns(() => plugin.load(id, { ssr: false }));
				expect(warns.some(w => w.includes('but no _guard'))).toBe(false);
			}
		});

		it('still warns when a guarded room or multiplayer turns on a lobby list with enumerable or meta', () => {
			setup({
				'room-enumerable.js': `
import { live } from 'svelte-realtime/server';
export const game = live.room({
	topic: (ctx, id) => 'game:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user),
	enumerable: true
});
`,
				'room-enumerable-fn.js': `
import { live } from 'svelte-realtime/server';
export const game = live.room({
	topic: (ctx, id) => 'game:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user),
	enumerable: (ctx) => Boolean(ctx.user)
});
`,
				'room-meta.js': `
import { live } from 'svelte-realtime/server';
export const game = live.room({
	topic: (ctx, id) => 'game:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user),
	meta: (args) => ({ id: args[0] })
});
`,
				'mp-enumerable.js': `
import { live } from 'svelte-realtime/server';
export const canvas = live.multiplayer({
	topic: (ctx, id) => 'canvas:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user),
	enumerable: true
});
`,
				'mp-meta.js': `
import { live } from 'svelte-realtime/server';
export const canvas = live.multiplayer({
	topic: (ctx, id) => 'canvas:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user),
	meta: (args) => ({ id: args[0] })
});
`
			});

			const plugin = createPlugin();
			for (const id of ['\0live:room-enumerable', '\0live:room-enumerable-fn', '\0live:room-meta', '\0live:mp-enumerable', '\0live:mp-meta']) {
				const warns = captureWarns(() => plugin.load(id, { ssr: false }));
				expect(warns.some(w => w.includes('but no _guard'))).toBe(true);
			}
		});

		it('still warns when a guarded room shares a file with an unguarded handler or has no unconditional guard', () => {
			setup({
				'room-plus-rpc.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
	topic: (ctx, id) => 'board:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user)
});
export const ping = live(async () => 'pong');
`,
				'room-plus-stream.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
	topic: (ctx, id) => 'board:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user)
});
export const feed = live.stream('feed', async () => []);
`,
				'room-plus-unguarded-room.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
	topic: (ctx, id) => 'board:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user)
});
export const openBoard = live.room({
	topic: (ctx, id) => 'open:' + id,
	init: async () => []
});
`,
				'room-no-guard.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
	topic: (ctx, id) => 'board:' + id,
	init: async () => []
});
`,
				'mp-no-guard.js': `
import { live } from 'svelte-realtime/server';
export const canvas = live.multiplayer({
	topic: (ctx, id) => 'canvas:' + id,
	init: async () => []
});
`,
				'room-falsy-guards.js': `
import { live } from 'svelte-realtime/server';
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: undefined });
`,
				'room-false-guard.js': `
import { live } from 'svelte-realtime/server';
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: false });
`,
				'room-null-guard.js': `
import { live } from 'svelte-realtime/server';
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: (null) });
`,
				'room-conditional-guard.js': `
import { live } from 'svelte-realtime/server';
const enabled = true;
const check = (ctx) => Boolean(ctx.user);
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: enabled ? check : undefined });
`,
				'room-optional-chain-guard.js': `
import { live } from 'svelte-realtime/server';
import { auth } from './auth.js';
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: auth?.requireMember });
`,
				'room-and-guard.js': `
import { live } from 'svelte-realtime/server';
const enabled = true;
const check = (ctx) => Boolean(ctx.user);
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: enabled && check });
`,
				'room-or-guard.js': `
import { live } from 'svelte-realtime/server';
import { fallback, check } from './auth.js';
export const a = live.room({ topic: (ctx, id) => 'a:' + id, init: async () => [], guard: fallback || check });
`,
				'room-open-spread.js': `
import { live } from 'svelte-realtime/server';
import { baseConfig } from './base.js';
export const board = live.room({
	...baseConfig,
	topic: (ctx, id) => 'board:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user)
});
`,
				'mp-open-spread.js': `
import { live } from 'svelte-realtime/server';
import { baseConfig } from './base.js';
export const canvas = live.multiplayer({
	...baseConfig,
	topic: (ctx, id) => 'canvas:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user)
});
`,
				'mp-wrapper.js': `
import { live } from 'svelte-realtime/server';
import { withDefaults } from './base.js';
export const canvas = live.multiplayer(withDefaults({
	topic: (ctx, id) => 'canvas:' + id,
	init: async () => [],
	guard: (ctx) => Boolean(ctx.user)
}));
`,
				'mp-ternary.js': `
import { live } from 'svelte-realtime/server';
const strict = false;
export const canvas = live.multiplayer(strict
	? { topic: (ctx, id) => 'canvas:' + id, init: async () => [], guard: (ctx) => Boolean(ctx.user) }
	: { topic: (ctx, id) => 'canvas:' + id, init: async () => [] });
`
			});

			const plugin = createPlugin();
			for (const id of [
				'\0live:room-plus-rpc', '\0live:room-plus-stream', '\0live:room-plus-unguarded-room',
				'\0live:room-no-guard', '\0live:mp-no-guard', '\0live:room-falsy-guards',
				'\0live:room-false-guard', '\0live:room-null-guard', '\0live:room-conditional-guard',
				'\0live:room-optional-chain-guard', '\0live:room-and-guard', '\0live:room-or-guard',
				'\0live:room-open-spread', '\0live:mp-open-spread', '\0live:mp-wrapper', '\0live:mp-ternary'
			]) {
				const warns = captureWarns(() => plugin.load(id, { ssr: false }));
				expect(warns.some(w => w.includes('but no _guard'))).toBe(true);
			}
		});
	});
});

// - defineTopics static-analysis warning ------------------------------------

describe('defineTopics static-analysis warning', () => {
	afterEach(teardown);

	function writeTopicsFile(relPath, content) {
		const full = resolve(testRoot, relPath);
		mkdirSync(resolve(full, '..'), { recursive: true });
		writeFileSync(full, content);
	}

	function captureWarns(fn) {
		const warns = [];
		const orig = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));
		try { fn(); } finally { console.warn = orig; }
		return warns;
	}

	it('does not warn when no defineTopics call exists anywhere', () => {
		setup({
			'feed.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('legacy:topic', async () => []);
`
		});

		const plugin = createPlugin();
		const warns = captureWarns(() => plugin.load('\0live:__registry', { ssr: true }));
		expect(warns.some(w => w.includes('not in your TOPICS registry'))).toBe(false);
	});

	it('warns when string-literal topic does not match any registered pattern', () => {
		writeTopicsFile('src/lib/topics.js', `
import { defineTopics } from 'svelte-realtime/server';
export const TOPICS = defineTopics({
  audit: (orgId) => \`audit:\${orgId}\`,
  feed: 'feed:notices'
});
`);
		setup({
			'mystream.js': `
import { live } from 'svelte-realtime/server';
export const wrong = live.stream('mistyped-topic', async () => []);
`
		});

		const plugin = createPlugin();
		const warns = captureWarns(() => plugin.load('\0live:__registry', { ssr: true }));
		expect(warns.some(w => w.includes("topic 'mistyped-topic' is not in your TOPICS registry"))).toBe(true);
	});

	it('does not warn when literal matches a static-string pattern', () => {
		writeTopicsFile('src/lib/topics.js', `
import { defineTopics } from 'svelte-realtime/server';
export const TOPICS = defineTopics({
  feed: 'feed:notices'
});
`);
		setup({
			'feed.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('feed:notices', async () => []);
`
		});

		const plugin = createPlugin();
		const warns = captureWarns(() => plugin.load('\0live:__registry', { ssr: true }));
		expect(warns.some(w => w.includes('not in your TOPICS registry'))).toBe(false);
	});

	it('does not warn when literal matches an arrow-function template pattern', () => {
		writeTopicsFile('src/lib/topics.js', `
import { defineTopics } from 'svelte-realtime/server';
export const TOPICS = defineTopics({
  audit: (orgId) => \`audit:\${orgId}\`,
  rooms: (orgId, room) => \`room:\${orgId}:\${room}\`
});
`);
		setup({
			'audit.js': `
import { live } from 'svelte-realtime/server';
export const auditFeed = live.stream('audit:org-123', async () => []);
`,
			'rooms.js': `
import { live } from 'svelte-realtime/server';
export const room = live.stream('room:org-1:lobby', async () => []);
`
		});

		const plugin = createPlugin();
		const warns = captureWarns(() => plugin.load('\0live:__registry', { ssr: true }));
		const offending = warns.filter(w => w.includes('not in your TOPICS registry'));
		expect(offending).toEqual([]);
	});

	it('warns on live.channel() literals using the same registry', () => {
		writeTopicsFile('src/lib/topics.js', `
import { defineTopics } from 'svelte-realtime/server';
export const TOPICS = defineTopics({
  typing: (room) => \`typing:\${room}\`
});
`);
		setup({
			'channel.js': `
import { live } from 'svelte-realtime/server';
export const wrong = live.channel('not-a-channel', { merge: 'presence' });
`
		});

		const plugin = createPlugin();
		const warns = captureWarns(() => plugin.load('\0live:__registry', { ssr: true }));
		expect(warns.some(w => w.includes("live.channel topic 'not-a-channel'") && w.includes('not in your TOPICS registry'))).toBe(true);
	});

	it('finds defineTopics calls in nested src subdirectories', () => {
		writeTopicsFile('src/server/contracts/topics.js', `
import { defineTopics } from 'svelte-realtime/server';
export const TOPICS = defineTopics({ heartbeat: 'sys:heartbeat' });
`);
		setup({
			'pulse.js': `
import { live } from 'svelte-realtime/server';
export const ok = live.stream('sys:heartbeat', async () => null);
export const bad = live.stream('sys:wrongbeat', async () => null);
`
		});

		const plugin = createPlugin();
		const warns = captureWarns(() => plugin.load('\0live:__registry', { ssr: true }));
		expect(warns.some(w => w.includes("'sys:heartbeat'"))).toBe(false);
		expect(warns.some(w => w.includes("'sys:wrongbeat'") && w.includes('not in your TOPICS registry'))).toBe(true);
	});
});

// - hooks.ws.js detection ----------------------------------------------------

describe('hooks.ws.js detection', () => {
	afterEach(teardown);

	function captureWarns(run) {
		const warns = [];
		const original = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));
		try { run(); } finally { console.warn = original; }
		return warns;
	}

	it('suggests arming and message without duplicating existing cleanup exports', () => {
		setup({ 'counter.js': 'export const counter = live.stream("count", () => 0);' });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.js'), "export { close, unsubscribe } from 'svelte-realtime/server';");
		const warnings = captureWarns(() => createPlugin().buildStart()).filter(warning => warning.includes('hooks.ws'));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('Add: export const { init, open, message } = realtime();');
	});

	it('warns once about both cleanup handlers when only message is exported', () => {
		setup({ 'counter.js': 'export const counter = live.stream("count", () => 0);' });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.js'), "export { message } from 'svelte-realtime/server';");
		const warnings = captureWarns(() => createPlugin().buildStart()).filter(warning => warning.includes('hooks.ws'));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('missing unsubscribe and close');
		expect(warnings[0]).toContain('stream bookkeeping stays until the socket closes');
		expect(warnings[0]).toContain('connection state remains after disconnect');
	});

	it.each([
		['unsubscribe', "export { message, close } from 'svelte-realtime/server'; export type { unsubscribe } from './types';"],
		['close', "export { message, unsubscribe } from 'svelte-realtime/server'; import type { close } from './types'; export { close };"],
		['close', "export { message, unsubscribe } from 'svelte-realtime/server'; export declare function close(): void;"]
	])('identifies missing runtime %s despite a type-only export', (missing, source) => {
		setup({ 'counter.js': 'export const counter = live.stream("count", () => 0);' });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), source);
		const warnings = captureWarns(() => createPlugin().buildStart()).filter(warning => warning.includes('hooks.ws'));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('missing ' + missing + '.');
	});

	const withHooks = body => `import { realtime, pushHooks } from 'svelte-realtime/server';
		const rt = realtime({});
		export const { message, close, unsubscribe } = rt;
		${body}`;

	it.each([
		withHooks('export function init(ctx) { setupA(ctx); setupB(); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { await rt.init(ctx); const client = await setup(ctx); if (client) start(client); }'),
		withHooks('export async function init({ platform }) { await rt.init({ platform }); await setup(platform); }'),
		withHooks('export const { open } = rt; export async function init(ctx) { await setupA(ctx); return rt.init(ctx); }'),
		withHooks('export const { subscribe } = rt; export async function init(ctx) { const client = await setup(ctx); return rt.init(ctx); }'),
		withHooks('export const { subscribeBatch } = rt; export async function init({ platform }) { await setupA(platform); rt.init({ platform }); }'),
		withHooks('export function open(ws,ctx) { rt.open(ws,ctx); } export async function init(ctx) { await setupA(ctx); await rt.init(ctx); }'),
		withHooks('export const { init } = rt;'),
		withHooks('export const init = async ctx => { await rt.init(ctx); await bus.init(ctx); startPresence(); };'),
		"import { realtime } from 'svelte-realtime/server'; const hooks = realtime(); export const { message, close, unsubscribe } = hooks; export async function init(ctx) { await hooks.init(ctx); await setup(ctx); }",
		withHooks('export function open(ws, ctx) { pushHooks.open(ws, ctx); }'),
		withHooks(`export function open(ws, ctx) {
			const { platform } = ctx;
			bestEffort('bus', () => bus.hooks.open(ws, ctx));
			bestEffort('join', () => presence.join(ws, 'global', platform));
			pushHooks.open(ws, ctx);
			bestEffort('registry', () => registry.hooks.open(ws, ctx));
		}`),
		withHooks('const onOpen = (socket, context) => rt.open(socket, context); export { onOpen as open };'),
		"import { realtime } from 'svelte-realtime/server'; export const { init, message, close, unsubscribe } = realtime();",
		"import { realtime as liveHooks } from 'svelte-realtime/server'; const hooks = liveHooks(); export const { open: hookOpen, message, close, unsubscribe } = hooks; export { hookOpen as open };",
		"import { pushHooks } from 'svelte-realtime/server'; export const open = pushHooks.open; export { message, close, unsubscribe } from 'svelte-realtime/server';",
		"import { board } from './live/collab.js'; export const { open, close, message, unsubscribe, init, shutdown } = board.hooks;",
		"import { live, realtime } from 'svelte-realtime/server'; const hooks = realtime(); const registry = { hooks: { open() {}, close() {} } }; export const { message, unsubscribe, shutdown } = hooks; export function init(ctx) { live.configurePush({ remoteRegistry: registry }); return hooks.init(ctx); } export const open = registry.hooks.open; export const close = registry.hooks.close;",
		"import { realtime as liveHooks } from 'svelte-realtime/server'; const hooks = liveHooks(); export const init = async ctx => hooks.init(ctx); export const { message, close, unsubscribe } = hooks;",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export function init(ctx) { if (ctx.platform.smooth) throw new Error('already armed'); initRealtime(ctx); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, open: openRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export const open = (ws, ctx) => { if (!ctx.platform) { throw new Error('missing platform'); } openRealtime(ws, ctx); };",
		"import { realtime, createMessage } from 'svelte-realtime/server'; const { init: initRealtime, close, unsubscribe } = realtime(); export { close, unsubscribe }; export const message = createMessage({}); export async function init(ctx) { if (!ctx.platform) throw new Error('missing'); await initRealtime(ctx); await setup(ctx); }"
	])('accepts a known Realtime arming hook', source => {
		setup({
			'counter.js': 'export const counter = live.stream("count", () => 0);',
			'collab.js': "import { live } from 'svelte-realtime/server'; export const board = live.room({ topic: 'board', init: () => [] });"
		});
		writeFileSync(resolve(testRoot, 'src/hooks.ws.mjs'), source);
		expect(captureWarns(() => createPlugin().buildStart()).filter(warning => warning.includes('hooks.ws'))).toEqual([]);
	});

	it.each([
		withHooks('export async function init(ctx) { await setupA(ctx); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { const client = await setup(ctx); return rt.init(ctx); }'),
		withHooks('export async function init({ platform }) { const { client } = await setup(platform); connect(client); await rt.init({ platform }); }'),
		withHooks('export async function init(ctx) { await setupA(ctx); await rt.init(ctx); }'),
		withHooks('export async function init({ platform }) { await setupA(platform); rt.init({ platform }); }'),
		withHooks('export async function init(ctx) { log(await setup(ctx)); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { for await (const x of entries) add(x); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { await rt.init(ctx); const rt = other(); }'),
		withHooks('export async function init(ctx) { await rt.init(ctx); if (ready) { var rt = other(); } }'),
		withHooks('export async function init(ctx) { await rt.init(ctx); function ctx() {} }'),
		withHooks('const other = realtime(); export const { open } = other; export async function init(ctx) { await setup(ctx); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { await setup(ctx); if (ready) await rt.init(ctx); }'),
		withHooks('export async function init(ctx) { await setup(ctx); await rt.init(other); }'),
		withHooks('export async function init(ctx) { await setup(ctx = other); await rt.init(ctx); }'),
		withHooks('export async function init(ctx) { const client = await setup(ctx = other); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { const { hooks: rt } = await setup(ctx); return rt.init(ctx); }'),
		withHooks('export async function init(ctx) { const client = await setup(ctx); if (!client) return; return rt.init(ctx); }'),
		withHooks('export async function init({ platform }) { await rt.init({ platform: other }); }'),
		withHooks('export async function init(ctx) { await bus.init(ctx); }'),
		withHooks('export function init(rt) { return rt.init(rt); }'),
		withHooks('export function open(ws, ctx) { if (!ctx.user) return; pushHooks.open(ws, ctx); }'),
		withHooks('export function open(ws, ctx) { const { pushHooks } = ctx; pushHooks.open(ws, ctx); }'),
		withHooks('export function open(ws, ctx) { const { platform } = ctx; if (!platform) return; pushHooks.open(ws, ctx); }'),
		withHooks('export async function open(ws, ctx) { const client = await setup(ctx); pushHooks.open(ws, ctx); }'),
		withHooks('export function open(ws, ctx) { schedule(() => pushHooks.open(ws, ctx)); }'),
		withHooks('export function open(ws, ctx) { pushHooks.open(ctx, ws); }'),
		withHooks('export function open(pushHooks, ctx) { pushHooks.open(pushHooks, ctx); }'),
		withHooks('export async function open(ws, ctx) { await setup(ctx); pushHooks.open(ws, ctx); }'),
		withHooks('export async function open(ws, ctx) { setup(await prepare()); pushHooks.open(ws, ctx); }'),
		"export { message, close, unsubscribe } from 'svelte-realtime/server';",
		"export { message, close, unsubscribe } from 'svelte-realtime/server'; export type { init } from './types';",
		"export function init() {} export function message() {} export function close() {} export function unsubscribe() {}",
		"export { arm as subscribe, handler as message, closed as close, left as 'unsubscribe' } from './handlers';",
		"export * from './handlers';",
		"import { board } from './live/other.js'; export const { init, message, close, unsubscribe } = board.hooks;",
		"import { realtime } from 'svelte-realtime/server'; const hooks = realtime(); export function init(ctx) { if (ctx) return hooks.init(ctx); } export const { message, close, unsubscribe } = hooks;",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export function init(ctx) { if (ctx.platform.smooth) return; initRealtime(ctx); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export async function init(ctx) { if (await check(ctx)) throw new Error('bad'); initRealtime(ctx); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export async function init(ctx) { if (ctx.platform.smooth) { for await (const x of stream) {} throw new Error('bad'); } initRealtime(ctx); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export async function init(ctx) { if (ctx.platform.smooth) { await using x = getRes(); throw new Error('bad'); } initRealtime(ctx); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export function init(ctx) { if (cond) { if (skip) return; throw new Error('bad'); } initRealtime(ctx); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime, message, close, unsubscribe } = realtime(); export { message, close, unsubscribe }; export function init(initRealtime) { initRealtime(initRealtime); }",
		"import { realtime } from 'svelte-realtime/server'; const { init: initRealtime } = realtime(); export const { message, close, unsubscribe } = realtime(); export function init(ctx) { initRealtime(ctx); }"
	])('warns when an arming hook is absent or unverified', source => {
		setup({
			'counter.js': 'export const counter = live.stream("count", () => 0);',
			'other.js': 'export const board = makeHooks();'
		});
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), source);
		const warnings = captureWarns(() => createPlugin().buildStart()).filter(warning => warning.includes('hooks.ws'));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('Cannot verify that the exported hooks arm strict wire-subscribe authorization');
		expect(warnings[0]).toContain('Export init from realtime() to arm strict wire-subscribe authorization');
		expect(warnings[0]).toContain('export async function init(ctx) { await hooks.init(ctx); await setup(ctx); }');
	});

	it.each([
		['commented export', '// export { message };\nexport function upgrade() {}'],
		['string containing an export', 'const example = "export { message }";\nexport function upgrade() {}'],
		['handler exported under another name', "export { message as other } from 'svelte-realtime/server';"],
		['type-only declaration', 'export type { message } from "./types";'],
		['type-only specifier', 'export { type message } from "./types";'],
		['type-only imported binding', 'import type { message } from "./types"; export { message };'],
		['ambient declaration', 'export declare const message: () => void;']
	])('warns when %s does not provide a runtime handler', (_name, source) => {
		setup({ 'chat.js': 'export const send = live(async () => {});' });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), source);
		const warns = captureWarns(() => createPlugin().buildStart());
		expect(warns.some(w => w.includes('does not export'))).toBe(true);
		expect(warns.some(w => w.includes('} = realtime();'))).toBe(true);
	});

	it.each([
		['an alias', "export { handler as message } from './handler';"],
		['a string alias', "export { handler as 'message' } from './handler';"],
		['an escaped identifier', 'export const mess\\u0061ge = () => {};'],
		['a second variable declaration', 'export const upgrade = () => ({}), message = () => {};'],
		['a mutable binding', 'export let message = () => {};'],
		['a destructured binding', 'export const { handler: message } = handlers;'],
		['a typed handler', 'export const message: (value: unknown) => void = () => {};'],
		['an exported function', 'export async function message(value: unknown) {}'],
		['an unknown star re-export', "export * from './handlers';"]
	])('accepts %s as a possible runtime handler', (_name, source) => {
		setup({ 'chat.js': 'export const send = live(async () => {});' });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), source);
		const warns = captureWarns(() => createPlugin().buildStart());
		expect(warns.some(w => w.includes('does not export'))).toBe(false);
	});

	it('accepts the exact hook generated by the CLI', () => {
		setup({ 'chat.js': 'export const send = live(async () => {});' });
		const cli = readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8');
		const template = cli.match(/const UPGRADE_HOOK_SCAFFOLD = (`[\s\S]*?`);/);
		expect(template).not.toBeNull();
		const hook = new Function('renderScaffoldAuthWarningStatement', `return ${template[1]}`)(renderScaffoldAuthWarningStatement);
		expect(hook).toContain('export const { init, open, message, close, unsubscribe, shutdown } = realtime();');
		const missing = captureWarns(() => createPlugin().buildStart()).find(warning => warning.includes('hooks.ws'));
		expect(missing).toContain('export const { init, open, message, close, unsubscribe, shutdown } = realtime();');
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), hook);
		const warns = captureWarns(() => createPlugin().buildStart());
		expect(warns.some(w => w.includes('hooks.ws'))).toBe(false);
	});


	it('warns when live modules exist but src/hooks.ws.js is missing', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('no src/hooks.ws.js') && w.includes('WebSocket RPC will not work'))).toBe(true);
	});

	it('warns when hooks.ws.js exists but has no message export', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});
		// Write hooks.ws.js without message export
		mkdirSync(resolve(testRoot, 'src'), { recursive: true });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.js'), `
export function upgrade({ cookies }) {
  return {};
}
`);

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('does not export') && w.includes('message'))).toBe(true);
	});

	it('does not warn when hooks.ws.js has re-exported message', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});
		mkdirSync(resolve(testRoot, 'src'), { recursive: true });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.js'), `
import { realtime } from 'svelte-realtime/server';
export const { init, message, close, unsubscribe } = realtime();
export function upgrade() { return {}; }
`);

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('hooks.ws'))).toBe(false);
	});

	it('does not warn when hooks.ws.ts exists with message export', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});
		mkdirSync(resolve(testRoot, 'src'), { recursive: true });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), `
import { realtime } from 'svelte-realtime/server';
export const { init, message, close, unsubscribe } = realtime();
export function upgrade() { return {}; }
`);

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('hooks.ws'))).toBe(false);
	});

	it('does not warn for the scaffold import-then-export message form', () => {
		// The CLI scaffold and the e2e fixture both write
		//   import { message } from 'svelte-realtime/server';
		//   export { message };
		// (a bare specifier re-export with no `from` clause). This must be
		// recognised as exporting the handler - it previously tripped a false
		// "does not export a message handler" warning that sent newcomers
		// chasing a non-bug.
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});
		mkdirSync(resolve(testRoot, 'src'), { recursive: true });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.ts'), `
import { message } from 'svelte-realtime/server';
export { message };
export function upgrade() { return { id: 'x' }; }
`);

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('does not export'))).toBe(false);
	});

	it('does not warn for import-then-export with sibling handlers', () => {
		// The e2e fixture exports several handlers at once:
		//   export { message, close, unsubscribe };
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});
		mkdirSync(resolve(testRoot, 'src'), { recursive: true });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.js'), `
import { message, close, unsubscribe } from 'svelte-realtime/server';
export { message, close, unsubscribe };
export function upgrade() { return { id: 'x' }; }
`);

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('does not export'))).toBe(false);
	});

	it('does not warn when no live modules exist', () => {
		teardown(); // no src/live/ at all

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		// Should get the "no live modules found" warning, NOT the hooks.ws warning
		expect(warns.some(w => w.includes('hooks.ws'))).toBe(false);
	});

	it('accepts custom message handler defined in hooks.ws.js', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});
		mkdirSync(resolve(testRoot, 'src'), { recursive: true });
		writeFileSync(resolve(testRoot, 'src/hooks.ws.js'), `
import { createMessage, realtime } from 'svelte-realtime/server';
export const { init, close, unsubscribe } = realtime();
export const message = createMessage({ onError: console.error });
export function upgrade() { return {}; }
`);

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.buildStart();

		console.warn = origWarn;

		expect(warns.some(w => w.includes('hooks.ws'))).toBe(false);
	});
});

// - resolveId: /@svelte-realtime-registry ------------------------------------

describe('resolveId (registry URL)', () => {
	it('resolves /@svelte-realtime-registry to the registry virtual module for the server graph only', () => {
		const plugin = createPlugin();
		expect(plugin.resolveId('/@svelte-realtime-registry', undefined, { ssr: true })).toBe('\0live:__registry');
		// Client graph: never resolves - an anonymous GET of the URL
		// on a dev server would otherwise receive the full RPC route map.
		expect(plugin.resolveId('/@svelte-realtime-registry', undefined, { ssr: false })).toBeNull();
		expect(plugin.resolveId('/@svelte-realtime-registry')).toBeNull();
	});
});

// - registry / hooks co-location transform (cold-start dev registry fix) -----

describe('registry co-location transform', () => {
	afterEach(teardown);

	const SSR = { ssr: true };

	function devPlugin() {
		const plugin = svelteRealtime({ dir: 'src/live' });
		plugin.configResolved({ root: testRoot, build: {}, command: 'serve' });
		return plugin;
	}

	it('imports the registry from src/hooks.ws.ts in dev so the handler and registry share one module instance', () => {
		const plugin = devPlugin();
		const out = plugin.transform(
			`import { message } from 'svelte-realtime/server';\nexport { message };\n`,
			resolve(testRoot, 'src/hooks.ws.ts'),
			SSR
		);
		expect(out).toBeTruthy();
		expect(out.code).toContain('/@svelte-realtime-registry');
		expect(out.code).toContain('export { message }');
		expect(out.code.indexOf('/@svelte-realtime-registry'))
			.toBeLessThan(out.code.indexOf('export { message }'));
	});

	it('also injects for hooks.ws.js and hooks.ws.mjs', () => {
		const plugin = devPlugin();
		for (const ext of ['js', 'mjs']) {
			const out = plugin.transform('export const upgrade = () => ({});\n', resolve(testRoot, `src/hooks.ws.${ext}`), SSR);
			expect(out && out.code.includes('/@svelte-realtime-registry')).toBe(true);
		}
	});

	it('is idempotent - never double-injects', () => {
		const plugin = devPlugin();
		const id = resolve(testRoot, 'src/hooks.ws.ts');
		const first = plugin.transform('export {};\n', id, SSR);
		const second = plugin.transform(first.code, id, SSR);
		expect(second).toBeNull();
	});

	it('leaves non-hooks modules untouched', () => {
		const plugin = devPlugin();
		expect(plugin.transform('whatever', resolve(testRoot, 'src/routes/+page.svelte'), SSR)).toBeNull();
		expect(plugin.transform('whatever', resolve(testRoot, 'src/live/chat.ts'), SSR)).toBeNull();
	});

	it('does not inject into the client graph (ssr false) - keeps server code out of the browser bundle', () => {
		const plugin = devPlugin();
		expect(plugin.transform('export {};\n', resolve(testRoot, 'src/hooks.ws.ts'), { ssr: false })).toBeNull();
	});

	it('does not inject a sibling package hooks file outside this project root (monorepo scope)', () => {
		const plugin = devPlugin();
		const sibling = resolve(testRoot, '..').split('\\').join('/') + '/other-pkg/src/hooks.ws.ts';
		expect(plugin.transform('export {};\n', sibling, SSR)).toBeNull();
	});

	it('does not inject during build (production packaging uses the SSR input path)', () => {
		const plugin = svelteRealtime({ dir: 'src/live' });
		plugin.configResolved({ root: testRoot, build: {}, command: 'build' });
		expect(plugin.transform('export {};\n', resolve(testRoot, 'src/hooks.ws.ts'), SSR)).toBeNull();
	});
});

// - config hook --------------------------------------------------------------

describe('config hook', () => {
	it('injects registry when input is an object', () => {
		const plugin = createPlugin();
		const config = { build: { ssr: true, rollupOptions: { input: { index: 'src/index.js' } } } };
		plugin.config(config, { command: 'build' });
		expect(config.build.rollupOptions.input['__live-registry']).toBe('\0live:__registry');
		expect(config.build.rollupOptions.input.index).toBe('src/index.js');
	});

	it('injects registry when input is a string', () => {
		const plugin = createPlugin();
		const config = { build: { ssr: true, rollupOptions: { input: 'src/index.js' } } };
		plugin.config(config, { command: 'build' });
		expect(config.build.rollupOptions.input).toEqual({
			index: 'src/index.js',
			'__live-registry': '\0live:__registry'
		});
	});

	it('injects registry when input is an array', () => {
		const plugin = createPlugin();
		const config = { build: { ssr: true, rollupOptions: { input: ['src/a.js', 'src/b.js'] } } };
		plugin.config(config, { command: 'build' });
		expect(config.build.rollupOptions.input).toEqual({
			entry0: 'src/a.js',
			entry1: 'src/b.js',
			'__live-registry': '\0live:__registry'
		});
	});

	it('injects registry when rollupOptions is missing', () => {
		const plugin = createPlugin();
		const config = { build: { ssr: true } };
		plugin.config(config, { command: 'build' });
		expect(config.build.rollupOptions.input).toEqual({
			'__live-registry': '\0live:__registry'
		});
	});

	it('does nothing for non-SSR builds', () => {
		const plugin = createPlugin();
		const config = { build: { rollupOptions: { input: { index: 'src/index.js' } } } };
		plugin.config(config, { command: 'build' });
		expect(config.build.rollupOptions.input['__live-registry']).toBeUndefined();
	});
});

// - dynamic topics ------------------------------------------------------------

describe('dynamic topic detection', () => {
	afterEach(teardown);

	it('generates function wrapper for dynamic topic streams', () => {
		setup({
			'rooms.js': `
import { live } from 'svelte-realtime/server';
export const roomMessages = live.stream(
  (ctx, roomId) => 'chat:' + roomId,
  async (ctx, roomId) => [],
  { merge: 'crud', key: 'id' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:rooms', { ssr: false });

		expect(code).toContain('__stream');
		expect(code).toContain('true'); // isDynamic flag
		expect(code).toContain('export const roomMessages = __stream("rooms/roomMessages"');
	});

	it('static topic streams are NOT marked as dynamic', () => {
		setup({
			'items.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('items', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:items', { ssr: false });

		expect(code).toContain('export const items = __stream("items/items"');
		expect(code).not.toContain('true);'); // no isDynamic flag
	});

	// Single-arity ctx-only topic-fn - the secure-by-construction shape for
	// per-user / per-tenant streams. Before the arity-aware fix these were
	// classified as dynamic factories, leaving the natural `myStream.subscribe`
	// call shape with a runtime TypeError. The runtime side already supports
	// the static call (server _callTopicFn passes ctx and ignores empty args);
	// only the plugin classification was wrong.
	it('topic-fn with only a ctx param is treated as static', () => {
		setup({
			'events.js': `
import { live } from 'svelte-realtime/server';
export const myEvents = live.stream(
  (ctx) => 'events:' + ctx.user.id,
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:events', { ssr: false });

		expect(code).toContain('export const myEvents = __stream("events/myEvents"');
		expect(code).not.toContain('true);');
	});

	it('topic-fn with zero params is treated as static', () => {
		setup({
			'global.js': `
import { live } from 'svelte-realtime/server';
export const everyone = live.stream(
  () => 'global',
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:global', { ssr: false });

		expect(code).toContain('export const everyone = __stream("global/everyone"');
		expect(code).not.toContain('true);');
	});

	it('topic-fn named context (instead of ctx) is treated as static', () => {
		setup({
			'a.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream(
  (context) => 'feed:' + context.user.id,
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:a', { ssr: false });

		expect(code).toContain('export const feed = __stream("a/feed"');
		expect(code).not.toContain('true);');
	});

	it('topic-fn named _ctx (TS noUnusedParameters) is treated as static', () => {
		setup({
			'b.js': `
import { live } from 'svelte-realtime/server';
export const ping = live.stream(
  (_ctx) => 'ping',
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:b', { ssr: false });

		expect(code).toContain('export const ping = __stream("b/ping"');
		expect(code).not.toContain('true);');
	});

	it('topic-fn typed as LiveContext is treated as static', () => {
		setup({
			'c.ts': `
import { live } from 'svelte-realtime/server';
import type { LiveContext } from 'svelte-realtime/server';
export const inbox = live.stream(
  (ctx: LiveContext) => 'inbox:' + ctx.user.id,
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:c', { ssr: false });

		expect(code).toContain('export const inbox = __stream("c/inbox"');
		expect(code).not.toContain('true);');
	});

	it('async single-arity ctx-only topic-fn is treated as static', () => {
		setup({
			'd.js': `
import { live } from 'svelte-realtime/server';
export const live_inbox = live.stream(
  async (ctx) => 'inbox:' + ctx.user.id,
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:d', { ssr: false });

		expect(code).toContain('export const live_inbox = __stream("d/live_inbox"');
		expect(code).not.toContain('true);');
	});

	it('non-arrow function-expression with ctx param is treated as static', () => {
		setup({
			'e.js': `
import { live } from 'svelte-realtime/server';
export const profile = live.stream(
  function (ctx) { return 'profile:' + ctx.user.id; },
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:e', { ssr: false });

		expect(code).toContain('export const profile = __stream("e/profile"');
		expect(code).not.toContain('true);');
	});

	// The server calls every stream topic factory as (ctx, ...args), so a single
	// parameter is ctx whatever it is called: the stream takes no client args.
	it('a single parameter is ctx whatever its name: the stream is static', () => {
		setup({
			'f.js': `
import { live } from 'svelte-realtime/server';
export const room = live.stream(
  (roomId) => 'room:' + roomId,
  async (ctx, roomId) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:f', { ssr: false });

		expect(code).toContain('export const room = __stream("f/room"');
		expect(code).not.toContain('true);');
	});

	// A destructured first parameter destructures ctx.
	it('a destructured single parameter is ctx: the stream is static', () => {
		setup({
			'g.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream(
  ({ roomId }) => 'feed:' + roomId,
  async (ctx, args) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:g', { ssr: false });

		expect(code).toContain('export const feed = __stream("g/feed"');
		expect(code).not.toContain('true);');
	});

	it('a renamed ctx followed by a client arg is dynamic, and so is a rest first parameter', () => {
		setup({
			'h.js': `
import { live } from 'svelte-realtime/server';
export const renamed = live.stream((c, roomId) => 'room:' + roomId, async (ctx, roomId) => [], { merge: 'set' });
export const rest = live.channel((...parts) => 'path:' + parts.slice(1).join('/'), { merge: 'set' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:h', { ssr: false });
		const line = (name) => code.split('\n').find((l) => l.startsWith('export const ' + name + ' ='));

		expect(line('renamed')).toContain('true);');
		expect(line('rest')).toContain('true);');
	});

	// Same arity logic must apply to the .d.ts emission so the typed surface
	// matches the runtime stub. A static stub typed as a factory is the
	// original bug; a static stub typed as StreamStore is the fix.
	it('emits StreamStore (not factory) in .d.ts for single-arity ctx-only topic', () => {
		setup({
			'inbox.ts': `
import { live } from 'svelte-realtime/server';
import type { LiveContext } from 'svelte-realtime/server';
export const inbox = live.stream(
  (ctx: LiveContext) => 'inbox:' + ctx.user.id,
  async (ctx) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/inbox"');
		// Static shape: bare StreamStore, no `(...) =>` factory wrapper before the &
		expect(content).toContain('export const inbox: $Client.StreamStore<$Server.StreamValue<__Live["inbox"]> | undefined> & { load<Args extends any[] | []>(');
		expect(content).not.toMatch(/export const inbox: \([^)]*\) => \$Client\.StreamStore/);
	});

	it('emits matching .d.ts and SSR stubs for function(c), destructured ctx, rest first param, and derived', () => {
		setup({
			'shapes.ts': `
import { live } from 'svelte-realtime/server';
export const byFn = live.stream(
  function (c) { return 'u:' + c.user.id; },
  async (ctx) => [],
  { merge: 'set' }
);
export const byDestruct = live.stream(
  ({ user }) => 'u:' + user.id,
  async (ctx) => [],
  { merge: 'set' }
);
export const byRest = live.channel(
  (...parts) => 'p:' + parts.slice(1).join('/'),
  { merge: 'set' }
);
export const byDerived = live.derived(
  (roomId: string) => ['room:' + roomId],
  async (ctx, roomId: string) => [],
  { merge: 'set' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const dts = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(dts).toContain('export const byFn: $Client.StreamStore<$Server.StreamValue<__Live["byFn"]> | undefined> & { load<Args extends any[] | []>(');
		expect(dts).toContain('export const byDestruct: $Client.StreamStore<$Server.StreamValue<__Live["byDestruct"]> | undefined> & { load<Args extends any[] | []>(');
		expect(dts).toContain('export const byRest: ((...args: $Server.StreamClientArgs<__Live["byRest"]>) => $Client.StreamStore<$Server.StreamValue<__Live["byRest"]> | undefined>) & { load<Args extends any[] | []>(');
		expect(dts).toContain('export const byDerived: ((...args: $Server.StreamClientArgs<__Live["byDerived"]>) => $Client.StreamStore<$Server.StreamValue<__Live["byDerived"]> | undefined>) & { load<Args extends any[] | []>(');

		const ssr = plugin.load('\0live:shapes', { ssr: true });
		expect(ssrStore(ssr, 'byFn').subscribe).toBeTypeOf('function');
		expect(ssrStore(ssr, 'byDestruct').subscribe).toBeTypeOf('function');
		expect(ssrStore(ssr, 'byRest')('id').subscribe).toBeTypeOf('function');
		expect(ssrStore(ssr, 'byDerived')('id').subscribe).toBeTypeOf('function');
	});
});

// - path traversal -----------------------------------------------------------

describe('path traversal prevention', () => {
	afterEach(teardown);

	it('rejects $live/ imports that escape the live directory', () => {
		setup({
			'chat.js': `export const send = live(async () => {});`
		});

		const plugin = createPlugin();
		// Attach a mock error method (Vite's plugin context)
		let errorMsg = null;
		plugin.error = (msg) => { errorMsg = msg; };

		const code = plugin.load('\0live:../../package', { ssr: false });

		// Should not have generated any stubs (file not found due to confinement)
		expect(errorMsg).not.toBeNull();
		expect(errorMsg).toContain('Could not resolve');
	});
});

// - Type declarations ---------------------------------------------------------

describe('type declarations', () => {
	afterEach(teardown);

	it.each(['js', 'ts'])('includes public RPC exports in generated %s declarations', extension => {
		const handler = extension === 'ts'
			? 'async (ctx: LiveContext, text: string, count: number): Promise<string> => text.repeat(count)'
			: 'async (ctx, text, count) => text.repeat(count)';
		setup({ ['open.' + extension]: `import { live } from 'svelte-realtime/server';
export const repeat = live.public(${handler});` });
		const plugin = createPlugin();
		plugin.buildStart();
		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/open"');
		expect(content).toContain('type __Live = typeof import("./open.js");');
		expect(content).toContain(extension === 'ts'
			? 'export const repeat: $Client.RpcClient<$Server.RpcOverloads<__Live["repeat"]> & ((...args: $Server.RpcClientArgs<__Live["repeat"]>) => Promise<$Server.LiveResult<__Live["repeat"]>>)>'
			: 'export const repeat: $Client.RpcClient<$Server.RpcOverloads<__Live["repeat"], true> & ((...args: $Server.JsClientArgs<$Server.RpcClientArgs<__Live["repeat"]>>) => Promise<$Server.LiveResult<__Live["repeat"], true>>)>');
		expect(content).not.toContain('ctx:');
	});

	it('generates $types.d.ts on buildStart with type queries for JS exports', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const sendMessage = live(async (ctx, text) => {});
export const messages = live.stream('messages', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const typesPath = resolve(liveDir, '$types.d.ts');
		expect(existsSync(typesPath)).toBe(true);

		const content = readFileSync(typesPath, 'utf-8');
		expect(content).toContain('declare module "$live/chat"');
		expect(content).toContain('sendMessage');
		expect(content).toContain('type __Live = typeof import("./chat.js");');
		expect(content).toContain('$Server.RpcClientArgs<__Live["sendMessage"]>');
		expect(content).toContain('messages');
		expect(content).toContain('$Client.StreamStore<$Server.StreamValue<__Live["messages"], true> | undefined>');
		expect(content).toContain('export const empty: $Client.CurrentReadable<undefined>');
	});

	it('does not rewrite $types.d.ts when the content is unchanged', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const sendMessage = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const typesPath = resolve(liveDir, '$types.d.ts');
		// Backdate the file so any rewrite is visible as a newer mtime
		const past = new Date(Date.now() - 60_000);
		utimesSync(typesPath, past, past);
		const before = statSync(typesPath).mtimeMs;

		plugin.buildStart();
		expect(statSync(typesPath).mtimeMs).toBe(before);

		// A real content change must still be written out
		writeFileSync(
			resolve(liveDir, 'chat.js'),
			`
import { live } from 'svelte-realtime/server';
export const sendMessage = live(async (ctx, text) => {});
export const deleteMessage = live(async (ctx, id) => {});
`
		);
		plugin.buildStart();
		expect(statSync(typesPath).mtimeMs).toBeGreaterThan(before);
		expect(readFileSync(typesPath, 'utf-8')).toContain('deleteMessage');
	});

	it('emits UploadHandle types for live.upload() exports', () => {
		setup({
			'uploads.js': `
import { live } from 'svelte-realtime/server';
export const avatar = live.upload(async (ctx, name) => ({ name }));
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/uploads"');
		expect(content).toContain('UploadHandle');
		expect(content).toContain("import type * as $Client from 'svelte-realtime/client'");
		expect(content).toMatch(/avatar:\s*\(source:\s*Blob\s*\|\s*ArrayBuffer/);
		expect(content).toContain('$Client.UploadHandle<$Server.LiveResult<__Live["avatar"], true>>');
	});

	it('generates typed declarations for TS files (strips ctx param)', () => {
		setup({
			'chat.ts': `
import { live, LiveError } from 'svelte-realtime/server';
import type { LiveContext } from 'svelte-realtime/server';

export const sendMessage = live(async (ctx: LiveContext, text: string, roomId: number): Promise<{ id: number }> => {
  return { id: 1 };
});
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/chat"');
		expect(content).toContain('sendMessage');
		expect(content).toContain('$Server.RpcClientArgs<__Live["sendMessage"]>');
		// Should NOT contain ctx
		expect(content).not.toContain('ctx:');
		expect(content).toContain('Promise<$Server.LiveResult<__Live["sendMessage"]>>');
	});

	it('a destructured first parameter is ctx: the client args start at the second', () => {
		setup({
			'feed.ts': `
import { live } from 'svelte-realtime/server';

export const feed = live.stream(
  ({ user }, roomId: string) => 'feed:' + roomId,
  async (ctx, roomId: string) => [],
  { merge: 'crud' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/feed"');
		expect(content).toContain('export const feed: ((...args: $Server.StreamClientArgs<__Live["feed"]>) => $Client.StreamStore<$Server.StreamValue<__Live["feed"]> | undefined>) & { load<Args extends any[] | []>(');
		expect(content).not.toContain('{ user }');
	});

	it('a lone destructured parameter is ctx: the stream takes no client args', () => {
		setup({
			'rooms.ts': `
import { live } from 'svelte-realtime/server';

export const room = live.stream(
  ({ roomId }: { roomId: string }) => 'room:' + roomId,
  async (ctx) => [],
  { merge: 'crud' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/rooms"');
		expect(content).toContain('export const room: $Client.StreamStore<$Server.StreamValue<__Live["room"]> | undefined> & { load<Args extends any[] | []>(');
	});

	it('a lone destructured parameter with ctx-like names is ctx', () => {
		setup({
			'mixed.ts': `
import { live } from 'svelte-realtime/server';

export const mixed = live.stream(
  ({ user, roomId }: { user: string, roomId: string }) => 'mixed:' + roomId,
  async (ctx) => [],
  { merge: 'crud' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/mixed"');
		expect(content).toContain('export const mixed: $Client.StreamStore<$Server.StreamValue<__Live["mixed"]> | undefined> & { load<Args extends any[] | []>(');
		expect(content).not.toContain('{ user');
	});

	it('handles default string containing comma without generating broken type', () => {
		setup({
			'commas.ts': `
import { live } from 'svelte-realtime/server';

export const feed = live.stream(
  (ctx, roomId: string = 'a,b') => 'r:' + roomId,
  async (ctx) => [],
  { merge: 'crud' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/commas"');
		expect(content).not.toContain("b')");
		expect(content).toContain('$Server.StreamClientArgs<__Live["feed"]>');
	});

	it('comparison operator in default does not swallow later params', () => {
		setup({
			'cmp.ts': `
import { live } from 'svelte-realtime/server';

export const feed = live.stream(
  (ctx, roomId = 1 < 2 ? 'yes' : 'no', docId: string) => 'r:' + docId,
  async (ctx) => [],
  { merge: 'crud' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/cmp"');
		expect(content).toContain('$Server.StreamClientArgs<__Live["feed"]>');
	});

	it('generic type annotation is still handled correctly', () => {
		setup({
			'generic.ts': `
import { live } from 'svelte-realtime/server';

export const feed = live.stream(
  (ctx: { items: Map<string, number> }, docId: string) => 'r:' + docId,
  async (ctx) => [],
  { merge: 'crud' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/generic"');
		expect(content).toContain('$Server.StreamClientArgs<__Live["feed"]>');
	});

	it('extracts stream return types from TS files', () => {
		setup({
			'items.ts': `
import { live } from 'svelte-realtime/server';
import type { LiveContext } from 'svelte-realtime/server';

interface Item { id: number; name: string; }

export const items = live.stream('items', async (ctx: LiveContext): Promise<Item[]> => {
  return [];
}, { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/items"');
		expect(content).toContain('$Client.StreamStore<$Server.StreamValue<__Live["items"]> | undefined>');
	});

	it('handles mixed RPC and stream exports', () => {
		setup({
			'board.js': `
import { live } from 'svelte-realtime/server';
export const addCard = live(async (ctx, text) => {});
export const cards = live.stream('cards', async (ctx) => [], { merge: 'crud' });
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('addCard');
		expect(content).toContain('cards');
		expect(content).toContain('StreamStore');
	});

	it('handles multiple modules', () => {
		setup({
			'chat.js': `export const send = live(async (ctx) => {});`,
			'admin.js': `export const ban = live(async (ctx) => {});`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/chat"');
		expect(content).toContain('declare module "$live/admin"');
	});

	it('skips generation when typedImports is false', () => {
		setup({
			'chat.js': `export const send = live(async (ctx) => {});`
		});

		const plugin = createPlugin({ typedImports: false });
		plugin.buildStart();

		expect(existsSync(resolve(liveDir, '$types.d.ts'))).toBe(false);
	});

	it('handles nested directories', () => {
		setup({
			'rooms/lobby.js': `
import { live } from 'svelte-realtime/server';
export const join = live(async (ctx) => {});
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/rooms/lobby"');
	});

	it('imports StreamStore from svelte-realtime/client for stream exports', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain("StreamStore");
		expect(content).toContain("from 'svelte-realtime/client'");
		expect(content).toContain("import type * as $Client from 'svelte-realtime/client'");
		expect(content).toContain("export const empty: $Client.CurrentReadable<undefined>");
	});

	it('generates .load() type on static stream declarations', () => {
		setup({
			'items.ts': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('items', async (ctx): Promise<Item[]> => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('$Client.StreamStore<$Server.StreamValue<__Live["items"]> | undefined>');
		expect(content).toContain('load<Args extends any[] | []>(platform: any, options?: { args?: $Server.StreamLoadArgs<Args, $Server.StreamClientArgs<__Live["items"]>>; user?: import(\'svelte-realtime/server\').RegisteredUser; fallback?: any; onError?: (err: any) => void | Promise<void> }): Promise<$Server.StreamLoadResult<__Live["items"]>>');
	});

	it('generates .load() type on dynamic stream declarations', () => {
		setup({
			'board.ts': `
import { live } from 'svelte-realtime/server';
export const notes = live.stream(
  (ctx, boardId: string) => 'notes:' + boardId,
  async (ctx, boardId: string): Promise<Note[]> => [],
  { merge: 'crud', key: 'id' }
);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('(...args: $Server.StreamClientArgs<__Live["notes"]>) => $Client.StreamStore<$Server.StreamValue<__Live["notes"]> | undefined>');
		expect(content).toContain('load<Args extends any[] | []>(platform: any, options?: { args?: $Server.StreamLoadArgs<Args, $Server.StreamClientArgs<__Live["notes"]>>; user?: import(\'svelte-realtime/server\').RegisteredUser; fallback?: any; onError?: (err: any) => void | Promise<void> }): Promise<$Server.StreamLoadResult<__Live["notes"]>>');
	});

	it('generates .load() type on JS stream declarations', () => {
		setup({
			'feed.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream('feed', async (ctx) => [], { merge: 'latest' });
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('$Client.StreamStore<$Server.StreamValue<__Live["feed"], true> | undefined> & { load<Args extends any[] | []>(platform: any, options?: { args?: $Server.StreamLoadArgs<Args, $Server.JsClientArgs<$Server.StreamClientArgs<__Live["feed"]>>>; user?: import(\'svelte-realtime/server\').RegisteredUser; fallback?: any; onError?: (err: any) => void | Promise<void> }): Promise<$Server.StreamLoadResult<__Live["feed"], true>> }');
	});

	it('generates .load() type on channel declarations', () => {
		setup({
			'events.js': `
import { live } from 'svelte-realtime/server';
export const notifications = live.channel('notifications');
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('$Client.StreamStore<$Server.StreamValue<__Live["notifications"], true> | undefined> & { load<Args extends any[] | []>(platform: any');
	});

	it('types the .load() fallback and onError SSR-degradation options', () => {
		setup({
			'feed.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream('feed', async () => []);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('fallback?: any; onError?: (err: any) => void | Promise<void>');
	});
});

// - live.validated() client stubs ---------------------------------

describe('live.validated() stubs', () => {
	afterEach(teardown);

	it('generates __rpc() stub for live.validated() export', () => {
		setup({
			'forms.js': `
import { live } from 'svelte-realtime/server';
export const submit = live.validated(schema, async (ctx, input) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:forms', { ssr: false });

		expect(code).toContain("import { __rpc } from 'svelte-realtime/client'");
		expect(code).toContain('export const submit = __rpc("forms/submit")');
	});

	it('does not duplicate when both live() and live.validated() match same name', () => {
		setup({
			'dedup.js': `
import { live } from 'svelte-realtime/server';
export const action = live.validated(schema, async (ctx, input) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:dedup', { ssr: false });

		const count = (code.match(/export const action/g) || []).length;
		expect(count).toBe(1);
	});

	it('does not warn about live.validated() exports being unwrapped', () => {
		setup({
			'nowarn.js': `
import { live } from 'svelte-realtime/server';
export const send = live.validated(schema, async (ctx, input) => {});
`
		});

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		plugin.load('\0live:nowarn', { ssr: false });

		console.warn = origWarn;

		expect(warns.some(w => w.includes("'send'") && w.includes('not wrapped'))).toBe(false);
	});
});

// - live.cron() registration --------------------------------------

describe('live.cron() registration', () => {
	afterEach(teardown);

	it('generates __registerCron call in registry', () => {
		setup({
			'jobs.js': `
import { live } from 'svelte-realtime/server';
export const refreshStats = live.cron('*/5 * * * *', 'stats', async () => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__registerCron("jobs/refreshStats"');
		expect(code).toContain("import { __registerCron } from 'svelte-realtime/server'");
	});

	it('does not generate client stub for cron exports', () => {
		setup({
			'cron.js': `
import { live } from 'svelte-realtime/server';
export const tick = live.cron('* * * * *', 'tick', async () => {});
`
		});

		const warns = [];
		const origWarn = console.warn;
		console.warn = (...args) => warns.push(args.join(' '));

		const plugin = createPlugin();
		const code = plugin.load('\0live:cron', { ssr: false });

		console.warn = origWarn;

		// Cron should not have an __rpc or __stream stub
		expect(code).not.toContain('__rpc("cron/tick")")');
		expect(code).not.toContain('__stream("cron/tick")")');
		// Should not warn about unwrapped export
		expect(warns.some(w => w.includes("'tick'") && w.includes('not wrapped'))).toBe(false);
	});
});

// - SSR stubs with .load() ----------------------------------------

describe('SSR stubs with .load()', () => {
	afterEach(teardown);

	it('generates .load() wrapper for stream exports in SSR mode', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: true });

		expect(code).toContain("import { readable as svelteReadable } from 'svelte/store'");
		expect(code).toContain("import { __directCall } from 'svelte-realtime/server'");
		expect(ssrStore(code, 'messages').__streamPath).toBe('chat/messages');
		expect(code).toContain('_messages.load = (platform, options) => __directCall("chat/messages"');
		expect(code).toContain("export { _messages as messages }");
	});

	it('wraps dynamic streams as functions returning readable() in SSR mode', () => {
		setup({
			'board.js': `
import { live } from 'svelte-realtime/server';
export const notes = live.stream((ctx, boardId) => 'notes/' + boardId, async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:board', { ssr: true });

		expect(code).toContain("import { readable as svelteReadable } from 'svelte/store'");
		expect(ssrStore(code, 'notes')('id').__streamPath).toBe('board/notes');
		expect(code).toContain('_notes.load = (platform, options) => __directCall("board/notes"');
		expect(code).toContain("export { _notes as notes }");
	});

	it('SSR stub uses static readable shape for ctx-only topic (parity with client stub)', () => {
		// Regression: vite.js's `_isDynamicExport` was updated in 0.5.0-next.8
		// to classify single-arity ctx-only topics as static, but the SSR
		// generator continued to use the older arity-blind regex. Result:
		// client stub said "static StreamStore" while SSR stub said "factory
		// function" - pages compiled against the static shape would call
		// `factory.subscribe(...)` during SSR and crash with "store.subscribe
		// is not a function". This test pins them to agree.
		setup({
			'auth.js': `
import { live } from 'svelte-realtime/server';
export const inbox = live.stream(
	(ctx) => 'inbox:' + ctx.user.id,
	(ctx) => [],
	{ merge: 'crud', key: 'id' }
);
`
		});

		const plugin = createPlugin();

		const ssrCode = plugin.load('\0live:auth', { ssr: true });
		// Static SSR shape: a readable directly, NOT a factory
		expect(ssrStore(ssrCode, 'inbox').subscribe).toBeTypeOf('function');

		const clientCode = plugin.load('\0live:auth', { ssr: false });
		// Static client shape: __stream(path, options) - NO trailing `, true`
		// (which would mark it dynamic). The trailing arg is what
		// _generateClientStubs emits for dynamic exports.
		expect(clientCode).toMatch(/__stream\("auth\/inbox",\s*\{[^}]*\}\);/);
		expect(clientCode).not.toMatch(/__stream\("auth\/inbox",[\s\S]*,\s*true\)/);
	});

	it('SSR stub uses factory shape for ctx + client-arg topic (parity with client stub)', () => {
		// Mirror of the above for the genuinely-dynamic case: when the topic
		// function takes a client arg in addition to ctx, both SSR and client
		// stubs emit factory shape. Only source via
		// `_isDynamicExport`.
		setup({
			'rooms.js': `
import { live } from 'svelte-realtime/server';
export const messages = live.stream(
	(ctx, roomId) => 'room:' + roomId,
	(ctx, roomId) => [],
	{ merge: 'crud', key: 'id' }
);
`
		});

		const plugin = createPlugin();

		const ssrCode = plugin.load('\0live:rooms', { ssr: true });
		expect(ssrStore(ssrCode, 'messages')('id').subscribe).toBeTypeOf('function');

		const clientCode = plugin.load('\0live:rooms', { ssr: false });
		expect(clientCode).toMatch(/__stream\("rooms\/messages",[\s\S]*,\s*true\);/);
	});

	it('enumerable room SSR stub renders an empty lobby whose list() resolves to an empty array', async () => {
		setup({
			'game.js': `
import { live } from 'svelte-realtime/server';
export const game = live.room({
	topic: (ctx, id) => 'game:' + id,
	topicArgs: 1,
	init: async () => [],
	enumerable: true
});
`
		});

		const plugin = createPlugin();
		const ssrCode = plugin.load('\0live:game', { ssr: true });
		const factory = ssrCode.match(/rooms: (\(\) => \(\{.*?\}\))/);
		expect(factory).not.toBeNull();
		const lobby = new Function('return ' + factory[1])()();
		expect(lobby.rooms).toBeInstanceOf(Map);
		expect(lobby.rooms.size).toBe(0);
		await expect(lobby.list()).resolves.toEqual([]);
		expect(() => lobby.destroy()).not.toThrow();
	});

	it('simple re-export when module has no streams', () => {
		setup({
			'rpc.js': `
import { live } from 'svelte-realtime/server';
export const doThing = live(async (ctx) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:rpc', { ssr: true });

		expect(code).toContain('export * from ');
		expect(code).not.toContain('__directCall');
	});

	it('static stream SSR stub has .hydrate() that returns readable with data', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const messages = live.stream('messages', async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', { ssr: true });

		expect(get(ssrStore(code, 'messages').hydrate([1]))).toEqual([1]);
	});

	it('dynamic stream SSR stub factory returns store with .hydrate()', () => {
		setup({
			'board.js': `
import { live } from 'svelte-realtime/server';
export const notes = live.stream((ctx, boardId) => 'notes/' + boardId, async (ctx) => [], { merge: 'crud', key: 'id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:board', { ssr: true });

		expect(get(ssrStore(code, 'notes')('id').hydrate([2]))).toEqual([2]);
	});
});

// - Replay option extraction --------------------------------------

describe('replay option extraction', () => {
	afterEach(teardown);

	it('includes replay in client stub options when replay: true', () => {
		setup({
			'replay.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream('feed', async (ctx) => [], { merge: 'latest', max: 50, replay: true });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:replay', { ssr: false });

		expect(code).toContain('"replay":true');
	});

	it('does not include replay when replay: false', () => {
		setup({
			'norep.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream('feed', async (ctx) => [], { merge: 'latest', replay: false });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:norep', { ssr: false });

		expect(code).not.toContain('"replay"');
	});
});

// - DevTools injection --------------------------------------------

describe('devtools injection', () => {
	it('injects devtools middleware in dev mode via configureServer', () => {
		const plugin = svelteRealtime({ dir: 'src/live' });
		plugin.configResolved({ root: testRoot, build: {}, command: 'serve' });

		const middlewares = [];
		const mockServer = {
			middlewares: { use: (fn) => middlewares.push(fn) },
			httpServer: { once: () => {} },
			watcher: { on: () => {} },
		};
		plugin.configureServer.call({ load: () => {} }, mockServer);

		// Should have registered at least one middleware (devtools injection)
		expect(middlewares.length).toBeGreaterThan(0);
	});

	it('does not register the unsupported HTML hook', () => {
		const plugin = svelteRealtime({ dir: 'src/live' });
		plugin.configResolved({ root: testRoot, build: {}, command: 'serve' });

		expect(plugin).not.toHaveProperty('transformIndexHtml');
	});

	it('does not inject devtools middleware when disabled', () => {
		const plugin = svelteRealtime({ dir: 'src/live', devtools: false });
		plugin.configResolved({ root: testRoot, build: {}, command: 'serve' });

		const middlewares = [];
		const mockServer = {
			middlewares: { use: (fn) => middlewares.push(fn) },
			httpServer: { once: () => {} },
			watcher: { on: () => {} },
		};
		plugin.configureServer.call({ load: () => {} }, mockServer);

		// The startup gate middleware remains; no middleware wraps the response.
		const write = () => true, end = () => {}, writeHead = () => {};
		const res = { write, end, writeHead };
		expect(middlewares).toHaveLength(1);
		let passed = 0;
		for (const middleware of middlewares) middleware({ url: '/' }, res, () => { passed++; });
		expect(passed).toBe(middlewares.length);
		expect(res).toEqual({ write, end, writeHead });
		expect(res.write).toBe(write);
		expect(res.end).toBe(end);
		expect(res.writeHead).toBe(writeHead);
	});
});

// - live.validated() type declarations ----------------------------

describe('live.validated() type declarations', () => {
	afterEach(teardown);

	it('includes validated exports in type declarations', () => {
		setup({
			'forms.js': `
import { live } from 'svelte-realtime/server';
export const submit = live.validated(schema, async (ctx, input) => {});
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/forms"');
		expect(content).toContain('submit');
	});
});

// - live.derived() client stubs and registry ---------------------------------

describe('live.derived() vite integration', () => {
	afterEach(teardown);

	it('generates __stream client stub for derived exports', () => {
		setup({
			'stats.js': `
import { live } from 'svelte-realtime/server';
export const summary = live.derived(['orders', 'inventory'], async () => {
  return { total: 0 };
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:stats', {});

		expect(code).toContain('__stream("stats/summary"');
		expect(code).toContain("import { __stream }");
	});

	it('registers derived in registry with __registerDerived', () => {
		setup({
			'stats.js': `
import { live } from 'svelte-realtime/server';
export const summary = live.derived(['orders', 'inventory'], async () => {
  return { total: 0 };
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("stats/summary"');
		expect(code).toContain('__registerDerived("stats/summary"');
	});

	it('generates dynamic __stream client stub for dynamic derived exports', () => {
		setup({
			'dashboard.js': [
				"import { live } from 'svelte-realtime/server';",
				'export const stats = live.derived(',
				'  (orgId) => ["members:" + orgId, "emails:" + orgId],',
				'  async (ctx, orgId) => {',
				'    return { members: 42, emails: 100 };',
				'  },',
				'  { debounce: 100 }',
				');'
			].join('\n')
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:dashboard', {});

		expect(code).toContain('__stream("dashboard/stats"');
		expect(code).toContain(', true)');
		expect(code).toContain("import { __stream }");
	});

	it('generates SSR factory for dynamic derived', () => {
		setup({
			'dashboard.js': [
				"import { live } from 'svelte-realtime/server';",
				'export const stats = live.derived(',
				'  (orgId) => ["members:" + orgId],',
				'  async (ctx, orgId) => ({ count: 0 })',
				');'
			].join('\n')
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:dashboard', { ssr: true });

		expect(ssrStore(code, 'stats')('id').subscribe).toBeTypeOf('function');
	});

	it('keeps a ctx-named first parameter on a live.derived source factory (matches server sourceFactory(...args))', () => {
		setup({
			'ctxparam.ts': [
				"import { live } from 'svelte-realtime/server';",
				'export const scoped = live.derived(',
				'  (ctx: string) => ["src:" + ctx],',
				'  async (liveCtx, ctx: string): Promise<string> => ctx',
				');'
			].join('\n')
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const clientCode = plugin.load('\0live:ctxparam', { ssr: false });
		expect(clientCode).toContain('__stream("ctxparam/scoped"');
		expect(clientCode).toContain(', true)');

		const ssrCode = plugin.load('\0live:ctxparam', { ssr: true });
		expect(ssrStore(ssrCode, 'scoped')('id').subscribe).toBeTypeOf('function');

		const dts = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(dts).toContain('export const scoped: ((...args: $Server.StreamClientArgs<__Live["scoped"]>) => $Client.StreamStore<$Server.StreamValue<__Live["scoped"]> | undefined>) & { load<Args extends any[] | []>(');
	});
});

// - live.flag() client stubs and registry ------------------------------------

describe('live.flag() vite integration', () => {
	afterEach(teardown);

	it('generates a set-merge __stream client stub for flag exports', () => {
		setup({
			'flags.js': `
import { live } from 'svelte-realtime/server';
export const maintenance = live.flag('flag:maintenance', false);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:flags', { ssr: false });

		expect(code).toContain("import { __stream } from 'svelte-realtime/client'");
		expect(code).toContain('export const maintenance = __stream("flags/maintenance"');
		expect(code).toContain('"merge":"set"');
	});

	it('registers a flag as a plain stream (no __registerDerived)', () => {
		setup({
			'flags.js': `
import { live } from 'svelte-realtime/server';
export const maintenance = live.flag('flag:maintenance', false);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("flags/maintenance"');
		expect(code).not.toContain('__registerDerived("flags/maintenance"');
	});

	it('emits an eager __registerFlag with the topic and a static initial value', () => {
		setup({
			'flags.js': `
import { live } from 'svelte-realtime/server';
export const maintenance = live.flag('flag:maintenance', false);
export const rollout = live.flag('flag:rollout', 'green');
export const bare = live.flag('flag:bare');
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// Watcher install is hoisted to registry load (eager), keyed by topic,
		// alongside the lazy stream __register.
		expect(code).toContain('__registerFlag("flag:maintenance", false)');
		expect(code).toContain('__registerFlag("flag:rollout", "green")');
		// A flag with no static initial value still installs the watcher.
		expect(code).toContain('__registerFlag("flag:bare")');
		// __registerFlag must be imported.
		expect(code).toContain('__registerFlag');
	});

	it('omits a non-literal initial value from __registerFlag (watcher still installs)', () => {
		setup({
			'flags.js': `
import { live } from 'svelte-realtime/server';
const computed = Math.random() > 0.5;
export const dynamic = live.flag('flag:dynamic', computed);
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// Non-literal second arg is not forwarded - the registry never evaluates
		// user expressions - but the watcher install is still emitted.
		expect(code).toContain('__registerFlag("flag:dynamic")');
		expect(code).not.toContain('computed');
	});

	it('emits a StreamStore type for flag exports', () => {
		setup({
			'flags.js': `
import { live } from 'svelte-realtime/server';
export const maintenance = live.flag('flag:maintenance', false);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		expect(content).toContain('declare module "$live/flags"');
		expect(content).toContain('maintenance');
		expect(content).toContain('StreamStore<any>');
	});
});

// - live.room() client stubs -------------------------------------------------

describe('live.room() vite integration', () => {
	afterEach(teardown);

	it('generates room namespace with data stream and actions', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
  topic: (ctx, boardId) => 'board:' + boardId,
  init: async (ctx, boardId) => [],
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  actions: {
    addCard: async (ctx, title) => ({ id: 1, title }),
    removeCard: async (ctx, cardId) => null
  }
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain("export const board = {");
		expect(code).toContain('data: __stream("collab/board/__data"');
		expect(code).toContain('presence: __stream("collab/board/__presence"');
		expect(code).toContain('cursors: __stream("collab/board/__cursors"');
		expect(code).toContain('addCard: __rpc("collab/board/__action/addCard")');
		expect(code).toContain('removeCard: __rpc("collab/board/__action/removeCard")');
	});

	it('registers room sub-streams in registry', () => {
		setup({
			'rooms.js': `
import { live } from 'svelte-realtime/server';
export const chat = live.room({
  topic: (ctx, id) => 'room:' + id,
  init: async (ctx, id) => [],
  actions: {
    send: async (ctx, text) => null
  }
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("rooms/chat/__data"');
		expect(code).toContain('__registerRoomActions("rooms/chat"');
	});
});

// - Parser robustness --------------------------------------------------------

describe('parser edge cases', () => {
	afterEach(teardown);

	it('handles quoted keys in stream options', () => {
		setup({
			'items.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('items', async () => [], { 'merge': 'latest', 'key': 'slug', 'max': 5 });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:items', {});

		expect(code).toContain('"merge":"latest"');
		expect(code).toContain('"key":"slug"');
		expect(code).toContain('"max":5');
	});

	it('handles hyphenated key values', () => {
		setup({
			'docs.js': `
import { live } from 'svelte-realtime/server';
export const docs = live.stream('docs', async () => [], { merge: 'crud', key: 'client-id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:docs', {});

		expect(code).toContain('"key":"client-id"');
	});

	it('does not extract actions from nested objects', () => {
		setup({
			'board.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
  topic: (ctx, id) => 'board:' + id,
  init: async (ctx, id) => ({ text: 'presence:', actions: { fake: true } }),
  actions: {
    send: async (ctx, text) => null
  }
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:board', {});

		expect(code).toContain('send: __rpc("board/board/__action/send")');
		expect(code).not.toContain('fake');
	});

	it('handles quoted room config keys', () => {
		setup({
			'room.js': `
import { live } from 'svelte-realtime/server';
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  init: async (ctx, id) => [],
  'presence': (ctx) => ({ name: ctx.user.name }),
  'actions': {
    move: async (ctx, pos) => null
  }
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:room', {});

		expect(code).toContain('presence: __stream("room/game/__presence"');
		expect(code).toContain('move: __rpc("room/game/__action/move")');
	});

	it('extracts room merge/key from quoted keys', () => {
		setup({
			'rk.js': `
import { live } from 'svelte-realtime/server';
export const board = live.room({
  topic: (ctx, id) => 'board:' + id,
  init: async (ctx, id) => [],
  'merge': 'set',
  'key': 'board-id'
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:rk', {});

		expect(code).toContain('"merge":"set"');
		expect(code).toContain('"key":"board-id"');
	});
});

// - live.channel() client stubs -----------------------------------

describe('live.channel() vite integration', () => {
	afterEach(teardown);

	it('generates __stream client stubs for static channel', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const typing = live.channel('typing:lobby', { merge: 'presence' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain("import { __stream } from 'svelte-realtime/client'");
		expect(code).toContain('__stream("collab/typing"');
		expect(code).toContain('"merge":"presence"');
	});

	it('generates __stream with isDynamic for dynamic channel', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const cursors = live.channel((ctx, docId) => 'cursors:' + docId, { merge: 'cursor', key: 'userId' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:collab', {});

		expect(code).toContain('__stream("collab/cursors"');
		expect(code).toContain(', true)');
		expect(code).toContain('"merge":"cursor"');
		expect(code).toContain('"key":"userId"');
	});

	it('registers channel in the registry', () => {
		setup({
			'collab.js': `
import { live } from 'svelte-realtime/server';
export const typing = live.channel('typing:lobby', { merge: 'presence' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		expect(code).toContain('__register("collab/typing"');
	});
});

// - live.webhook() client stubs ----------------------------------------------

describe('live.webhook() vite integration', () => {
	afterEach(teardown);

	it('does not generate client stub for webhook exports', () => {
		setup({
			'hooks.js': `
import { live } from 'svelte-realtime/server';
export const stripe = live.webhook('payments', {
  verify: ({ body, headers }) => JSON.parse(body),
  transform: (event) => ({ event: event.type, data: event.data })
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:hooks', {});

		// Webhook should NOT produce client stubs
		expect(code).not.toContain('__rpc("hooks/stripe"');
		expect(code).not.toContain('__stream("hooks/stripe"');
	});
});

describe('live.webhooks.outbound() vite integration', () => {
	afterEach(teardown);

	it('registers outbound webhooks server-side via __registerWebhookOut', () => {
		setup({
			'hooks.js': `
import { live } from 'svelte-realtime/server';
export const notifySlack = live.webhooks.outbound(['alerts'], { url: 'https://hooks.example.com/x' });
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });
		expect(code).toContain('__registerWebhookOut("hooks/notifySlack"');
	});

	it('does not generate a client stub for inbound or outbound webhooks', () => {
		setup({
			'hooks.js': `
import { live } from 'svelte-realtime/server';
export const inHook = live.webhooks.inbound('payments', { verify: ({ body }) => JSON.parse(body), transform: (e) => ({ event: 'created', data: e }) });
export const outHook = live.webhooks.outbound(['alerts'], { url: 'https://hooks.example.com/x' });
`
		});
		const plugin = createPlugin();
		const code = plugin.load('\0live:hooks', {});
		expect(code).not.toContain('__rpc("hooks/inHook"');
		expect(code).not.toContain('__stream("hooks/inHook"');
		expect(code).not.toContain('__rpc("hooks/outHook"');
		expect(code).not.toContain('__stream("hooks/outHook"');
	});
});

// - Schema evolution ----------------------------------------------

describe('schema evolution', () => {
	afterEach(teardown);

	it('includes version in client stub options', () => {
		setup({
			'todos.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('todos', async (ctx) => [], {
  merge: 'crud', key: 'id', version: 3,
  migrate: {
    1: (item) => ({ ...item, priority: 'medium' }),
    2: (item) => ({ ...item, completed: false })
  }
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:todos', {});

		expect(code).toContain('"version":3');
		expect(code).toContain('__stream("todos/items"');
	});
});

// - Balanced-brace option extraction -----------------------------------------

describe('stream option extraction with nested braces', () => {
	afterEach(teardown);

	it('extracts options correctly when init function body contains nested objects', () => {
		setup({
			'nested.js': `
import { live } from 'svelte-realtime/server';
export const items = live.stream('items', async (ctx) => {
  const config = { local: true, nested: { deep: 1 } };
  return db.query(config);
}, { merge: 'set', key: 'item_id' });
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:nested', { ssr: false });

		expect(code).toContain('"merge":"set"');
		expect(code).toContain('"key":"item_id"');
	});
});

// - Server-side HMR ----------------------------------------------------------

describe('handleHotUpdate (server-side HMR)', () => {
	afterEach(teardown);

	function createMockServer() {
		const invalidated = [];
		const modulesById = new Map();
		const modulesByFile = new Map();
		const ssrModules = new Map();
		// The server re-export entry returns HMR stubs
		ssrModules.set('/@svelte-realtime-server', {
			_prepareHmr: () => ({}),
			_restoreHmr: () => {},
		});
		ssrModules.set('/@svelte-realtime-registry', {});
		return {
			invalidated,
			modulesById,
			modulesByFile,
			ssrModules,
			moduleGraph: {
				getModuleById(id) { return modulesById.get(id) || null; },
				getModulesByFile(file) { return modulesByFile.get(file) || null; },
				invalidateModule(mod) { invalidated.push(mod); },
			},
			async ssrLoadModule(id) {
				const result = ssrModules.get(id);
				if (result instanceof Error) throw result;
				return result || {};
			},
		};
	}

	it('invalidates the registry virtual module on src/live/ file change', async () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const server = createMockServer();

		const registryMod = { id: '\0live:__registry' };
		const clientMod = { id: '\0live:chat' };
		server.modulesById.set('\0live:__registry', registryMod);
		server.modulesById.set('\0live:chat', clientMod);

		const chatFile = resolve(liveDir, 'chat.js');
		const result = await plugin.handleHotUpdate({ file: chatFile, server });

		expect(server.invalidated).toContain(registryMod);
		expect(server.invalidated).toContain(clientMod);
		expect(result).toEqual([clientMod]);
	});

	it('invalidates SSR modules by file path', async () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const server = createMockServer();
		const chatFile = resolve(liveDir, 'chat.js');

		const ssrMod = { id: chatFile };
		server.modulesByFile.set(chatFile.replaceAll('\\', '/'), new Set([ssrMod]));

		await plugin.handleHotUpdate({ file: chatFile, server });

		expect(server.invalidated).toContain(ssrMod);
	});

	it('calls _prepareHmr before re-importing and does not call _restoreHmr on success', async () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const server = createMockServer();
		const chatFile = resolve(liveDir, 'chat.js');

		let prepared = false;
		let restored = false;
		server.ssrModules.set('/@svelte-realtime-server', {
			_prepareHmr: () => { prepared = true; return {}; },
			_restoreHmr: () => { restored = true; },
		});

		await plugin.handleHotUpdate({ file: chatFile, server });

		expect(prepared).toBe(true);
		expect(restored).toBe(false);
	});

	it('calls _restoreHmr when registry re-import fails', async () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const chatFile = resolve(liveDir, 'chat.js');

		let restored = false;
		const snap = { test: true };
		let loadCount = 0;

		const server = {
			moduleGraph: {
				getModuleById() { return null; },
				getModulesByFile() { return null; },
				invalidateModule() {},
			},
			async ssrLoadModule(id) {
				loadCount++;
				// First call: the server re-export entry (succeeds)
				if (loadCount === 1) {
					return {
						_prepareHmr: () => snap,
						_restoreHmr: (s) => { restored = true; expect(s).toBe(snap); },
					};
				}
				// Second call: registry re-import (fails)
				throw new Error('Syntax error in chat.js');
			},
		};

		const errors = [];
		const origError = console.error;
		console.error = (...args) => errors.push(args.join(' '));

		await plugin.handleHotUpdate({ file: chatFile, server });

		console.error = origError;

		expect(restored).toBe(true);
		expect(errors.some(e => e.includes('HMR failed'))).toBe(true);
		expect(errors.some(e => e.includes('Previous handlers restored'))).toBe(true);
	});

	it('ignores the generated $types.d.ts and suppresses the fallback full reload', async () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const typesPath = resolve(liveDir, '$types.d.ts');
		expect(existsSync(typesPath)).toBe(true);
		const before = readFileSync(typesPath, 'utf-8');

		const server = createMockServer();
		let ssrLoads = 0;
		const origLoad = server.ssrLoadModule.bind(server);
		server.ssrLoadModule = async (id) => { ssrLoads++; return origLoad(id); };

		const result = await plugin.handleHotUpdate({ file: typesPath, server });

		// [] = handled with no affected modules, so Vite does not full-reload
		expect(result).toEqual([]);
		expect(server.invalidated).toHaveLength(0);
		expect(ssrLoads).toBe(0);
		// The handler must not have rewritten its own trigger file
		expect(readFileSync(typesPath, 'utf-8')).toBe(before);
	});

	it('ignores test files in the live dir', async () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`,
			'chat.test.js': `export const probe = 1;`
		});

		const plugin = createPlugin();
		const server = createMockServer();

		const result = await plugin.handleHotUpdate({
			file: resolve(liveDir, 'chat.test.js'),
			server,
		});

		expect(result).toBeUndefined();
		expect(server.invalidated).toHaveLength(0);
	});

	it('ignores files outside liveDir', async () => {
		setup({
			'chat.js': `export const send = live(async () => {});`
		});

		const plugin = createPlugin();
		const server = createMockServer();

		const result = await plugin.handleHotUpdate({
			file: '/some/other/file.js',
			server,
		});

		expect(result).toBeUndefined();
		expect(server.invalidated).toHaveLength(0);
	});
});

// - Import path escaping -----------------------------------------------------

describe('import path escaping', () => {
	afterEach(teardown);

	it('escapes single quotes in generated import paths', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// The generated import path should be JSON.stringify'd (double-quoted)
		// so it never breaks if the path contains quotes
		expect(code).not.toContain("import('");
		expect(code).toContain('import("');
	});
});

// - Codegen path injection ----------------------------------------------

describe('codegen path quoting (hostile module + relative paths)', () => {
	afterEach(teardown);

	it('JSON-quotes RPC module paths in client stubs (no single-quote interpolation)', () => {
		setup({
			'chat.js': `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, text) => {});
export const fetch = live(async (ctx) => 'data');
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:chat', {});

		// Unsafe form: __rpc('chat/send'); / __rpc('chat/fetch');
		// Emitted form: __rpc("chat/send"); / __rpc("chat/fetch");
		// The single-quote interpolation form is the BREACH point that lets
		// a path containing `'` escape the literal.
		expect(code).not.toMatch(/__rpc\('/);
		expect(code).toMatch(/__rpc\("chat\/send"\)/);
		expect(code).toMatch(/__rpc\("chat\/fetch"\)/);
	});

	it('JSON-quotes registration paths in the server registry (no single-quote interpolation)', () => {
		setup({
			'foo.js': `
import { live, guard } from 'svelte-realtime/server';
export const _guard = guard(() => {});
export const handler = live(async (ctx) => 'ok');
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// Unsafe form: __register('foo/handler', ...) / __registerGuard('foo', ...)
		// Emitted form: __register("foo/handler", ...) / __registerGuard("foo", ...)
		expect(code).not.toMatch(/__register\('/);
		expect(code).not.toMatch(/__registerGuard\('/);
		expect(code).toMatch(/__register\("foo\/handler"/);
		expect(code).toMatch(/__registerGuard\("foo"/);
	});

	it('produces parseable JS even when the relative path contains a single quote', () => {
		// Filenames containing `'` are legal on Windows and most Unixes; a
		// hostile dependency or a co-developer's bad rename can introduce
		// one. Dropped verbatim into a single-quoted JS string literal in the
		// generated registry, such a path would break out into a syntax error
		// at best (build fails) and an arbitrary expression at worst (code
		// execution in the generated server bundle).
		setup({
			"weird'name.js": `
import { live } from 'svelte-realtime/server';
export const handler = live(async (ctx) => 'ok');
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// Treat the registry as a freshly-generated script and parse it.
		// With single quotes the embedded `'` would end the string literal
		// early and this would throw a SyntaxError; it parses cleanly because
		// JSON.stringify wraps the path in `"..."` and escapes inner `"`.
		// Strip the leading ESM `import` statement so the body parses
		// inside `new Function` (which forbids ESM syntax). The lazy
		// `__L` helper line is preserved as part of the body.
		const body = code
			.split('\n')
			.filter((l) => !l.startsWith('import '))
			.join('\n');
		expect(() => new Function(
			'__register', '__registerGuard', '__registerCron',
			'__registerDerived', '__registerEffect', '__registerAggregate',
			'__registerRoomActions',
			body
		)).not.toThrow();
	});
	it('JSON-quotes the module name in $types.d.ts so a hostile filename cannot inject declarations', () => {
		// A filename containing `'` is legal on NTFS/ext4/APFS. Left raw, it
		// would break out of a single-quoted module-name string and inject
		// arbitrary declaration text; JSON-quoted, it stays inside the string.
		setup({
			"x'; export type PWNED = 1; declare module 'other.ts": `
import { live } from 'svelte-realtime/server';
export const a = live(async () => 1);
`,
			'ok.js': `
import { live } from 'svelte-realtime/server';
export const b = live(async () => 1);
`
		});

		const plugin = createPlugin();
		plugin.buildStart();

		const content = readFileSync(resolve(liveDir, '$types.d.ts'), 'utf-8');
		// Both the ambient name and the type query quote the complete path.
		const pwnedLines = content.split('\n').filter((l) => l.includes('PWNED'));
		expect(pwnedLines).toEqual([
			`declare module "$live/x'; export type PWNED = 1; declare module 'other" {`,
			`  type __Live = typeof import("./x'; export type PWNED = 1; declare module 'other.js");`
		]);
	});
});

// - Duplicate topic detection ------------------------------------------------

describe('duplicate topic detection', () => {
	afterEach(teardown);

	it('throws when two streams use the same static topic', () => {
		setup({
			'a.js': `
import { live } from 'svelte-realtime/server';
export const feed1 = live.stream('same-topic', async () => [], { merge: 'crud' });
`,
			'b.js': `
import { live } from 'svelte-realtime/server';
export const feed2 = live.stream('same-topic', async () => [], { merge: 'crud' });
`
		});

		const plugin = createPlugin();
		expect(() => plugin.load('\0live:__registry', { ssr: true })).toThrow('Duplicate stream topic');
	});

	it('throws when a stream uses a reserved __ prefix', () => {
		setup({
			'bad.js': `
import { live } from 'svelte-realtime/server';
export const feed = live.stream('__reserved', async () => [], { merge: 'crud' });
`
		});

		const plugin = createPlugin();
		expect(() => plugin.load('\0live:__registry', { ssr: true })).toThrow('reserved');
	});
});

// - Room sub-handler registry includes module path ---------------------------

describe('room sub-handler module path', () => {
	afterEach(teardown);

	it('passes module path to __register for room sub-handlers', () => {
		setup({
			'rooms.js': `
import { live } from 'svelte-realtime/server';
export const myRoom = live.room({
	topic: (ctx, id) => 'room:' + id,
	init: async (ctx, id) => [],
	presence: (ctx) => ({ name: 'test' }),
	cursors: true
});
`
		});

		const plugin = createPlugin();
		const code = plugin.load('\0live:__registry', { ssr: true });

		// Room sub-handlers should get explicit module path 'rooms' (not 'rooms/myRoom')
		expect(code).toContain('__register("rooms/myRoom/__data"');
		expect(code).toContain(', "rooms")');
		expect(code).toContain('__register("rooms/myRoom/__presence"');
		expect(code).toContain('__register("rooms/myRoom/__cursors"');
	});
});

// - rune features under an older Svelte ---------------------------------------

describe('rune features on a Svelte too old for them', () => {
	afterEach(() => teardown());

	const SOURCES = {
		multiplayer: `import { live } from 'svelte-realtime/server';
export const board = live.multiplayer({ topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [], presence: (ctx) => ({ name: ctx.user.name }), cursors: true });
`,
		doc: `import { live } from 'svelte-realtime/server';
export const notes = live.doc({ topic: (ctx, id) => 'notes:' + id, topicArgs: 1 });
`,
		smooth: `import { live } from 'svelte-realtime/server';
import { apply } from './shape.shared.js';
export const shape = live.smooth({ topic: (ctx, id) => 'shape:' + id, apply, initial: { x: 0, y: 0 }, topicArgs: 1 });
`,
		rooms: `import { live } from 'svelte-realtime/server';
export const game = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], enumerable: true });
`
	};
	const FEATURE = {
		multiplayer: 'uses live.multiplayer with presence, cursors, an owner or a field surface',
		doc: 'uses live.doc',
		smooth: 'uses live.smooth',
		rooms: 'uses an enumerable live.room'
	};

	/** Install a Svelte in the fixture root, where it shadows the repo's own. */
	function installSvelte(pkgJson) {
		mkdirSync(resolve(testRoot, 'node_modules/svelte'), { recursive: true });
		writeFileSync(resolve(testRoot, 'node_modules/svelte/package.json'), pkgJson);
	}
	/** Load $live/<name> as the client graph does, collecting build errors. */
	function loadClient(name) {
		const errors = [];
		const code = createPlugin().load.call({ error: (m) => errors.push(m) }, '\0live:' + name, { ssr: false });
		return { code, errors };
	}

	for (const kind of Object.keys(SOURCES)) {
		it('stops with an error naming the module and the feature: ' + kind, () => {
			setup({ [kind + '.js']: SOURCES[kind] });
			installSvelte(JSON.stringify({ name: 'svelte', version: '4.2.19' }));
			const { code, errors } = loadClient(kind);
			expect(code).toBe(null);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain('$live/' + kind + ' ' + FEATURE[kind]);
			expect(errors[0]).toContain('installs Svelte 4.\n');
			expect(errors[0]).toContain('Streams, RPCs and the $store syntax work on Svelte 4 as they are.');
		});

		it('generates it on Svelte 5: ' + kind, () => {
			setup({ [kind + '.js']: SOURCES[kind] });
			installSvelte(JSON.stringify({ name: 'svelte', version: '5.20.0' }));
			const { code, errors } = loadClient(kind);
			expect(errors).toEqual([]);
			expect(code).toContain("from 'svelte-realtime/" + kind + "'");
		});
	}

	it('stops a Svelte 5 older than 5.7 on the multiplayer room view, naming the version it needs', () => {
		setup({ 'multiplayer.js': SOURCES.multiplayer });
		installSvelte(JSON.stringify({ name: 'svelte', version: '5.6.2' }));
		const { code, errors } = loadClient('multiplayer');
		expect(code).toBe(null);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain('$live/multiplayer ' + FEATURE.multiplayer);
		expect(errors[0]).toContain('needs Svelte 5.7 or later, and this project installs Svelte 5.6.2');
	});

	it('checks every rune feature a module uses, not just the first one it imports', () => {
		setup({ 'collab.js': SOURCES.doc + SOURCES.multiplayer.replace("import { live } from 'svelte-realtime/server';\n", '') });
		installSvelte(JSON.stringify({ name: 'svelte', version: '5.6.2' }));
		const old = loadClient('collab');
		expect(old.code).toBe(null);
		expect(old.errors).toHaveLength(1);
		expect(old.errors[0]).toContain('$live/collab ' + FEATURE.multiplayer);
		expect(old.errors[0]).toContain('needs Svelte 5.7 or later');

		teardown();
		setup({ 'collab.js': SOURCES.doc + SOURCES.multiplayer.replace("import { live } from 'svelte-realtime/server';\n", '') });
		installSvelte(JSON.stringify({ name: 'svelte', version: '5.7.0' }));
		const current = loadClient('collab');
		expect(current.errors).toEqual([]);
		expect(current.code).toContain("from 'svelte-realtime/doc'");
		expect(current.code).toContain("from 'svelte-realtime/multiplayer'");
	});

	it('generates the multiplayer room view from Svelte 5.7, and the other rune features from 5.0', () => {
		for (const [kind, version] of [['multiplayer', '5.7.0'], ['doc', '5.0.0'], ['smooth', '5.0.0'], ['rooms', '5.0.0-next.1']]) {
			teardown();
			setup({ [kind + '.js']: SOURCES[kind] });
			installSvelte(JSON.stringify({ name: 'svelte', version }));
			const { code, errors } = loadClient(kind);
			expect(errors, kind + ' on ' + version).toEqual([]);
			expect(code).toContain("from 'svelte-realtime/" + kind + "'");
		}
	});

	it('generates a module that needs no rune feature as before', () => {
		setup({ 'chat.js': "import { live } from 'svelte-realtime/server';\nexport const messages = live.stream('chat', async () => []);\n" });
		installSvelte(JSON.stringify({ name: 'svelte', version: '4.2.19' }));
		const { code, errors } = loadClient('chat');
		expect(errors).toEqual([]);
		expect(code).toContain('__stream');
	});

	it('stays out of the way when the installed Svelte cannot be read', () => {
		setup({ 'multiplayer.js': SOURCES.multiplayer });
		installSvelte('not json');
		const { code, errors } = loadClient('multiplayer');
		expect(errors).toEqual([]);
		expect(code).toContain("from 'svelte-realtime/multiplayer'");
	});

	it('a flag spelled out as false generates nothing, so Svelte 4 builds it', () => {
		setup({
			'game.js': `import { live } from 'svelte-realtime/server';
export const game = live.room({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [], cursors: null, owner: false, enumerable: false // no lobby
});
`,
			'board.js': `import { live } from 'svelte-realtime/server';
export const board = live.multiplayer({ topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [], typing: false, locks: 0, reactions: undefined, cursors: /* off */ false, owner: false });
`
		});
		installSvelte(JSON.stringify({ name: 'svelte', version: '4.2.19' }));
		const game = loadClient('game');
		expect(game.errors).toEqual([]);
		expect(game.code).not.toContain('svelte-realtime/rooms');
		expect(game.code).not.toContain('__cursors');
		expect(game.code).not.toContain('__owner');
		// A presence field spelled out as off is not a presence field: no
		// presence function is required and no field wiring is generated.
		const board = loadClient('board');
		expect(board.errors).toEqual([]);
		expect(board.code).not.toContain('svelte-realtime/multiplayer');
		expect(board.code).not.toContain('_setField');
	});
});
