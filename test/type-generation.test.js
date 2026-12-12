import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import * as realtime from '../src/vite.js';
import { npmCli } from '../scripts/check-lockfiles.js';
import { execFileSync, PROCESS_TEST_TIMEOUT } from './process-fixtures.js';

const ownedRoots = [];
function fixture(dir = 'src/live') {
	const root = mkdtempSync(join(import.meta.dirname, '.type-generation-'));
	ownedRoots.push(root);
	mkdirSync(join(root, dir), { recursive: true });
	return root;
}
function source(root, name, content, dir = 'src/live') {
	const path = join(root, dir, name);
	mkdirSync(resolve(path, '..'), { recursive: true });
	writeFileSync(path, content);
	return path;
}
function diagnostics(root, dir = 'src/live', overrides = {}) {
	const options = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, ...overrides };
	const declarations = join(root, dir, '$types.d.ts');
	return ts.getPreEmitDiagnostics(ts.createProgram([
		join(root, 'consumer.ts'), ...(existsSync(declarations) ? [declarations] : [])
	], options))
		.map(d => ({ code: d.code, file: d.file?.fileName, line: d.file && d.file.getLineAndCharacterOfPosition(d.start).line + 1,
			message: ts.flattenDiagnosticMessageText(d.messageText, ' ') }));
}
afterEach(() => {
	for (const root of ownedRoots.splice(0)) {
		if (!root.startsWith(join(import.meta.dirname, '.type-generation-'))) throw new Error('Unexpected fixture path');
		rmSync(root, { recursive: true, force: true });
	}
});

describe('standalone live declaration generation', () => {
	it.each([true, false])('checks generated declarations and their consumers with allowJs=%s', allowJs => {
		const root = fixture();
		source(root, 'models.ts', 'export interface Owner { name: string }');
		source(root, 'nested/todos.ts', `
import { live } from 'svelte-realtime/server';
import type { Owner } from '../models.js';
import type { increment } from '$live/counter';
type Todo = { title: string; count: Awaited<ReturnType<typeof increment>> };
type Schema<Input, Output> = { '~standard': {
  types?: { input: Input; output: Output };
  version: 1; vendor: string; validate(value: unknown): { value: Output };
} };
declare const card: Schema<{ id: string }, { id: number }>;
declare const tuple: Schema<[string], [number]>;
export const addTodo = live(async (ctx, title: string, count = 0): Promise<Todo> => ({ title, count }));
export const whoOwns = live.public((ctx, id: string): Owner => ({ name: id }));
export const countTodos = live(() => 123);
export const rename = live.scoped(() => true, live.validated(card, async (ctx, input) => input.id.toFixed()));
export const save = live.upload(async (ctx, title: string) => title.length);
export const write = live.binary((ctx, bytes, owner: Owner) => owner.name);
export const feed = live.stream(
  ({ user }, id) => 'feed:' + id.toFixed(),
  async (ctx, id) => ({ id, label: id.toFixed() }), { args: tuple }
);
export const groups = live.stream((ctx, owner: Owner, page = 1) => owner.name + page, () => 1);
export const paged = live.stream((ctx, id: string) => 'page:' + id, async (ctx, id: string, limit: number = 1) => [limit]);
export const rows = live.stream((ctx, id) => 'rows:' + id, async (ctx, id: string) => id);
export const byTag = live.stream((ctx, team: string, tag) => team + tag, (ctx, team, tag: number) => tag);
export const reports = live.stream((ctx, id: string, page = 0) => id + page, (ctx, id, page: number) => page);
export const edits = live.stream((ctx, id: string) => 'edit:' + id, (ctx, id, ...notes: string[]) => notes);
export const stats = live.stream('stats', (ctx, count: number) => count);
export const search = live.stream((ctx, query?: string) => 'q:' + query, (ctx, query?: string, limit: number = 1) => limit);
export const tags = live.stream((ctx, ...names: string[]) => names.join(':'), (ctx, name, ...more: ('a' | 'b')[]) => name);
export const derived = live.derived((ctx: string) => [ctx], () => true);
export const alerts = live.channel((ctx, id: number) => 'alerts:' + id);
`);
		source(root, 'counter.ts', `
import { live } from 'svelte-realtime/server';
import type { whoOwns } from '$live/nested/todos';
type Owner = Awaited<ReturnType<typeof whoOwns>>;
export const increment = live(async () => 1);
export const LiveResult = live(() => 1);
export const StreamStore = live(() => 1);
export const counter = live.stream('counter', async () => 1, { merge: 'set' });
export const owners = live.public(live.stream('owners', async (): Promise<Owner[]> => []));
export const mode = live(async (): Promise<'export' | 'import'> => 'export');
`);
		source(root, 'notes.js', `
import { live } from 'svelte-realtime/server';
/** @param {import('svelte-realtime/server').LiveContext} ctx
 * @param {string} title */
function add(ctx, title) { return { title }; }
export const addNote = live(add);
export const total = live.stream('total', () => 1);
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { addTodo, whoOwns, countTodos, rename, save, write, feed, groups, paged, rows, byTag, reports, edits, stats, search, tags, derived, alerts } from '$live/nested/todos';
import { increment, counter, owners, mode } from '$live/counter';
// @ts-expect-error the type alias for the server module is private
import type { __Live } from '$live/counter';
import { addNote, total } from '$live/notes';
const todo = await addTodo('One');
const owner = await whoOwns('id');
const renamed: string = await rename({ id: '1' });
const bytes: number = await save(new ArrayBuffer(4), 'title');
const name: string = await write(new Uint8Array(0), owner);
const count: number = await counter.load({}, { fallback: 0, onError: err => console.log(err) });
const id: number | undefined = feed('1').current?.id;
await feed.load({}, { args: ['1'] });
const page: number | undefined = groups(owner).current;
paged('1'); paged('1', 2); rows('id'); byTag('staff', 2); reports('id', 0); edits('id', 'a', 'b');
const limits: number[] = await paged.load({}, { args: ['1', 2] });
// @ts-expect-error a loader-only limit has the declared type
paged('1', 'two');
// @ts-expect-error page results are numbers
(await paged.load({}, { args: ['1'] }))[0].toUpperCase();
search(); search('item', 2); tags('name', 'a', 'b');
await search.load({}, { args: ['item', 2] });
await stats.load({}, { args: [1] });
derived('room'); alerts(1); addNote('Title'); total.subscribe(n => n);
// @ts-expect-error a local alias retains the real field names
todo.titel;
// @ts-expect-error imported types stay in scope
owner.email;
// @ts-expect-error context is absent
addTodo({}, 'One');
// @ts-expect-error no arguments
countTodos(1);
// @ts-expect-error inferred synchronous result
(await countTodos()).toLowerCase();
// @ts-expect-error inferred asynchronous result
(await increment()).toLowerCase();
// @ts-expect-error the schema transforms string input to a number on the server
rename({ id: 1 });
// @ts-expect-error schema fields are required
rename({});
// @ts-expect-error upload arguments follow the source
save(new ArrayBuffer(4), 2);
// @ts-expect-error binary arguments follow the buffer
write(new Uint8Array(0), {});
// @ts-expect-error inferred store data
counter.current?.toLowerCase();
// @ts-expect-error inferred load result
(await counter.load({})).toLowerCase();
// @ts-expect-error aliases from a second module still resolve through a type-only cycle
owners.current?.[0].email;
// @ts-expect-error literal unions containing reserved words are preserved
const invalid: 'invalid' = await mode();
// @ts-expect-error validation also applies to the whole stream argument tuple
feed(1);
// @ts-expect-error direct loads validate the same wire arguments
feed.load({}, { args: [1] });
// @ts-expect-error the server sees the coerced number
feed('1').current?.id.toUpperCase();
// @ts-expect-error the topic takes an Owner even when the loader ignores it
groups('id');
// @ts-expect-error the optional limit is declared only by the loader
search.load({}, { args: ['item', '2'] });
// @ts-expect-error the topic rest parameter covers the untyped first loader parameter
tags(1);
// @ts-expect-error the loader restricts every trailing tag
tags('name', 'c');
// @ts-expect-error a loader-only parameter is checked on direct loads
edits.load({}, { args: ['1', 42] });
// @ts-expect-error the loader supplies the type for the unannotated topic parameter
rows(42);
// @ts-expect-error each callback can type a different position
byTag(1, 2);
// @ts-expect-error the second position comes from the loader
byTag('staff', '2');
// @ts-expect-error only the topic defaults the page
reports('id');
// @ts-expect-error loader rest parameters stay typed
edits('id', 1);
// @ts-expect-error a static stream load still forwards arguments to its loader
stats.load({}, { args: ['1'] });
// @ts-expect-error derived factories keep their first parameter
derived(1);
// @ts-expect-error channel factories strip only context
alerts('1');
// @ts-expect-error channels have no loader arguments
alerts(1, 'extra');
${allowJs ? `
// @ts-expect-error JSDoc argument
addNote(123);
// @ts-expect-error JSDoc result
(await addNote('title')).title.toFixed();
// @ts-expect-error JS stream init
total.current?.toUpperCase();
` : ''}
`);
		realtime.generateTypes({ root });
		const errors = diagnostics(root, 'src/live', { allowJs, checkJs: allowJs, skipLibCheck: false });
		// The Kit peer references an untyped cookie dependency in this checkout.
		// Keep every diagnostic from our declarations, server modules and consumer.
		expect(errors.filter(d => !(d.file?.endsWith('/@sveltejs/kit/types/index.d.ts')
			&& d.code === 7016 && d.message.includes("module 'cookie'")))).toEqual([]);
	}, 60000);

	it('types the streams and action calls that each room and multiplayer namespace exposes', () => {
		const root = fixture();
		source(root, 'collab.ts', `
import { live, type RoomActionContext, type RoomConfig } from 'svelte-realtime/server';
type Card = { title: string };
const actions = {
  async add(ctx: RoomActionContext, boardId: string, card: Card, index = 0) {
    ctx.publish('created', card);
    return { boardId, index };
  }
};
export const board = live.room({
  topic: (ctx, boardId: string) => 'board:' + boardId, topicArgs: 1,
  init: async (ctx, boardId: string, limit = 10) => [], presence: ctx => ({ name: ctx.user.name }),
  cursors: true, owner: true, enumerable: true,
  actions: {
    ...actions, rename: (ctx, boardId: string, title: string): number => title.length,
    reset: () => true,
    clean(ctx, id?: string, limit?: number) { return limit; },
    archive(ctx, ...args: any[]) { return true; },
    update(ctx, id, index: number) { return index; }
  }
});
const config: RoomConfig = { topic: () => 'fixed', init: async () => [] };
export const lobby = live.room(config);
const broadTopic: RoomConfig['topic'] = (ctx, ...args) => args.join(':');
export const custom = live.room({
  topic: broadTopic, topicArgs: 1, init: async () => [],
  actions: { ping: () => true, set(ctx, id: number, label: string) { return label; } }
});
`);
		source(root, 'nested/game.ts', `
import { live } from 'svelte-realtime/server';
export const game = live.multiplayer({
  topic: (ctx, guild: string, level: number) => guild + level, topicArgs: 2,
  presence: ctx => ({ id: ctx.user.id }), owner: true, cursors: true, reactions: true,
  actions: {
    async movePiece(ctx, guild: string, level: number, ...steps: number[]) { return steps.length; },
    restart(ctx, guild: string, level = 1) { return level; }
  }
});
export const minimal = live.multiplayer({ topic: () => 'fixed', topicArgs: 0, actions: { ready: () => true } });
`);
		source(root, 'chat.js', `
import { live } from 'svelte-realtime/server';
export const chat = live.room({ topic: () => 'chat', topicArgs: 0, init: async () => [],
  presence: ctx => ctx.user, actions: { send(ctx, text) { return text; } } });
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { board, lobby, custom } from '$live/collab';
import { game, minimal } from '$live/nested/game';
import { chat } from '$live/chat';
board.presence('b').subscribe(users => users);
board.data('b'); board.data('b', 20); board.cursors('b'); board.owner('b'); board.rooms().list();
const created: Promise<{ boardId: string; index: number }> = board.add('b', { title: 'Card' });
const renamed: Promise<number> = board.rename('b', 'Title');
board.add('b', { title: 'Card' }, 1);
board.reset('b'); board.update('b', 1);
board.clean('b'); board.clean('b', 2); board.archive('b', 1);
custom.data(1, 'extra'); custom.ping(1); custom.set(1, 'abc');
board.rename.fireAndForget('b', 'Title');
game.presence('guild', 1); game.cursors('guild', 1); game.owner('guild', 1); game.reactions('guild', 1);
game.room('guild', 1); game.watch('guild', 1); game.identify('member');
const moved: Promise<number> = game.movePiece('guild', 1, 2, 3);
game.restart('guild', 1);
const ready: Promise<boolean> = minimal.ready();
lobby.data(); chat.presence(); chat.send('hello').then(() => {});
// @ts-expect-error a room without presence has no roster stream
lobby.presence();
// @ts-expect-error roster streams take the same identifiers as the topic
board.presence(2);
// @ts-expect-error even an action ignoring its arguments needs the room id
board.reset();
// @ts-expect-error a loader argument cannot replace the topic ID
board.data(2, 10);
// @ts-expect-error an optional handler parameter does not make the topic ID optional
board.clean();
// @ts-expect-error the optional payload keeps its declared type
board.clean('b', '2');
// @ts-expect-error a rest-only handler still requires its topic ID
board.archive();
// @ts-expect-error a rest-only handler does not override the topic ID type
board.archive(2);
// @ts-expect-error an untyped topic does not erase the action's own signature
custom.set(1, 2);
// @ts-expect-error the second topic argument remains required despite the default
game.restart('guild');
// @ts-expect-error the typed topic supplies the unannotated action's room id
board.update(10, 1);
// @ts-expect-error no undeclared actions
board.remove('b');
// @ts-expect-error room ids are required before the action payload
board.add({ title: 'Card' });
// @ts-expect-error server context is absent
board.rename({}, 'b', 'Title');
// @ts-expect-error named payload types stay in scope
board.add('b', { title: 2 });
// @ts-expect-error action result is numeric
const wrong: Promise<string> = board.rename('b', 'Title');
// @ts-expect-error multiplayer actions preserve their leading room arguments
game.movePiece('guild', 'level');
// @ts-expect-error multiplayer action payload must be numeric
game.movePiece('guild', 1, 'right');
// @ts-expect-error a minimal multiplayer namespace has no presence
minimal.presence();
// @ts-expect-error a minimal multiplayer namespace has no roster view
minimal.room();
// @ts-expect-error a JS namespace still exposes only its declared members
chat.owner();
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root)).toEqual([]);
	}, 30000);

	it('keeps stream errors separate from typed data in a packed consumer', () => {
		const root = fixture();
		// Give the consumer its own package scope so imports resolve to the tarball.
		writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
		const [packed] = JSON.parse(execFileSync(process.execPath, [
			npmCli(), 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', root
		], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' }));
		const installed = join(root, 'node_modules/svelte-realtime');
		mkdirSync(installed, { recursive: true });
		execFileSync('tar', ['-xzf', packed.filename, '-C', installed, '--strip-components=1'], { cwd: root });
		source(root, 'catalog.ts', `
import { live } from 'svelte-realtime/server';
export const names = live.stream('names', async (): Promise<string[]> => []);
export const total = live.stream('total', async (): Promise<number> => 0);
export const entries = live.stream(
  (ctx, group: string) => 'entries:' + group,
  async (ctx, group: string): Promise<{ id: number; title: string }[]> => []
);
`);
		execFileSync(process.execPath, ['--input-type=module', '--eval',
			"import { generateTypes } from 'svelte-realtime/vite'; generateTypes();"
		], { cwd: root });
		writeFileSync(join(root, 'consumer.ts'), `
import { names, total, entries } from '$live/catalog';
import type { RpcError } from 'svelte-realtime/client';
const visible: string[] = (names.current ?? []).filter(n => n.length > 0);
const doubled: number = (total.current ?? 0) * 2;
const feed = entries('news');
const titles: string[] = (feed.current ?? []).map(row => row.title);
const failure: RpcError | null = feed.error.current;
// @ts-expect-error data can still be undefined while loading
const ready: number = total.current;
// @ts-expect-error the factory takes a string
entries(42);
// @ts-expect-error the loader returns numeric ids
const ids: string[] = (feed.current ?? []).map(row => row.id);
`);
		expect(diagnostics(root)).toEqual([]);
	}, PROCESS_TEST_TIMEOUT);

	it('typechecks a newly added module from a cold tree without running a build or its server code', () => {
		const root = fixture();
		source(root, 'widgets.ts', `
throw new Error('The declaration generator must not execute server modules');
import { live } from 'svelte-realtime/server';
export const makeWidget = live((ctx, name: string): number => name.length);
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { makeWidget } from '$live/widgets';
import { generateTypes, type GenerateTypesOptions } from 'svelte-realtime/vite';
const options: GenerateTypesOptions = { root: '.', dir: 'src/live' };
generateTypes(); generateTypes(options);
// @ts-expect-error a generator root must be a path string
generateTypes({ root: 42 });
// @ts-expect-error Vite plugin settings are not generation options
generateTypes({ typedImports: true });
const result: Promise<number> = makeWidget('widget');
// @ts-expect-error the ctx parameter is absent and the remaining argument stays typed
makeWidget(42);
void result;
`);
		expect(diagnostics(root).some(d => d.code === 2307 && d.message.includes('$live/widgets'))).toBe(true);
		realtime.generateTypes({ root });
		expect(diagnostics(root)).toEqual([]);
		for (const artifact of ['build', '.svelte-kit', 'vite.config.js']) expect(existsSync(join(root, artifact))).toBe(false);
	}, 30000);

	it('regenerates changed and added modules in a long-lived process and removes deleted declarations', () => {
		const root = fixture();
		const header = "import { live } from 'svelte-realtime/server';\n";
		const original = source(root, 'widgets.ts', header + "export const makeWidget = live((ctx, name: string): number => 1);");
		realtime.generateTypes({ root });
		writeFileSync(original, header + "export const makeWidget = live((ctx, count: number): string => 'value');");
		const added = source(root, 'nested/new.ts', header + "export const added = live((ctx, value: boolean): boolean => value);");
		realtime.generateTypes({ root });
		writeFileSync(join(root, 'consumer.ts'), `
import { makeWidget } from '$live/widgets';
import { added } from '$live/nested/new';
const result: Promise<string> = makeWidget(3);
const nested: Promise<boolean> = added(true);
// @ts-expect-error the old signature must not survive a source edit
makeWidget('stale');
void result; void nested;
`);
		expect(diagnostics(root)).toEqual([]);
		rmSync(original); realtime.generateTypes({ root });
		expect(readFileSync(join(root, 'src/live/$types.d.ts'), 'utf8')).not.toContain('$live/widgets');
		rmSync(added); realtime.generateTypes({ root });
		expect(existsSync(join(root, 'src/live/$types.d.ts'))).toBe(false);
	}, 30000);

	it('uses the configured live directory and preserves unchanged declaration mtimes', () => {
		const root = fixture('server/functions');
		source(root, 'rooms/lobby.ts', "export const greet = live((ctx, name: string): string => name);", 'server/functions');
		realtime.generateTypes({ root, dir: 'server/functions' });
		const output = join(root, 'server/functions/$types.d.ts');
		const oldTime = new Date('2000-01-01T00:00:00Z');
		utimesSync(output, oldTime, oldTime);
		realtime.generateTypes({ root, dir: 'server/functions' });
		expect(statSync(output).mtimeMs).toBe(oldTime.getTime());
		expect(readFileSync(output, 'utf8')).toContain('$live/rooms/lobby');
		expect(existsSync(join(root, 'src/live/$types.d.ts'))).toBe(false);
	});

	it('reports resolved missing paths while accepting an empty live directory', () => {
		const root = fixture();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			realtime.generateTypes({ root });
			expect(warn).not.toHaveBeenCalled();
			for (const options of [{ root, dir: 'src/typo' }, { root: join(root, 'absent') }]) {
				const path = resolve(options.root, options.dir ?? 'src/live');
				realtime.generateTypes(options);
				expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(path));
				expect(existsSync(path)).toBe(false);
				warn.mockClear();
			}
		} finally {
			warn.mockRestore();
		}
	});

	it('uses the working directory by default and tolerates a project with no live files', () => {
		const root = fixture();
		const previous = process.cwd();
		try { process.chdir(root); expect(() => realtime.generateTypes()).not.toThrow(); }
		finally { process.chdir(previous); }
		expect(existsSync(join(root, 'src/live/$types.d.ts'))).toBe(false);
	});

	it('reports a stale output that cannot be removed instead of silently retaining it', () => {
		const root = fixture();
		mkdirSync(join(root, 'src/live/$types.d.ts'));
		expect(() => realtime.generateTypes({ root })).toThrow(/directory|EISDIR/i);
	});
});

it('uses registered user data in generated stream loading options', { timeout: 30000 }, () => {
	const root = fixture();
	source(root, 'profile.ts', `
import { live } from 'svelte-realtime/server';
export const profile = live.stream('profile', (ctx): string => ctx.user.id);
`);
	writeFileSync(join(root, 'consumer.ts'), `
import 'svelte-realtime/server';
import { profile } from '$live/profile';
declare module 'svelte-realtime/server' {
  interface Register { user: { id: string; role: 'reader' | 'writer' } }
}
profile.load({}, { user: { id: '1', role: 'reader' } });
// @ts-expect-error generated loading options retain required registered fields
profile.load({}, { user: { id: '1' } });
// @ts-expect-error generated loading options reject unknown roles
profile.load({}, { user: { id: '1', role: 'owner' } });
`);
	realtime.generateTypes({ root });
	expect(diagnostics(root)).toEqual([]);
});
