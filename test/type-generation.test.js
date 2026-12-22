import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import * as realtime from '../src/vite.js';
import { inventoryMarkdown } from '../scripts/check-doc-code.js';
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
		source(root, 'defaults.ts', `
import { live, type LiveContext } from 'svelte-realtime/server';
const ordinary = async (ctx: LiveContext, a: string, b = 5) => a.length + b;
export const named = live(ordinary);
export const inline = live(async (ctx: LiveContext, a: string, b = 5) => a.length + b);
export const inferred = live((ctx, b = 5) => {
  // @ts-expect-error ctx is a LiveContext
  ctx.missing;
  return b + 1;
});
export const annotated = live((ctx, b: 1 | 2 = 1) => b);
export const mixed = live((ctx, a = 5, extra: string) => extra.trim().length + a);
export const optional = live((ctx, a?: string, b = 5) => (a?.trim().length ?? 0) + b);
export const page = live((ctx, { limit } = { limit: 5 }) => limit);
export const total = live((ctx, ...values: number[]) => values.length);
export const join = live((ctx, prefix: string, ...words: string[]) => prefix + words.join());
export const spreadTyped = live((...args: [LiveContext, string, number?]) => args[1].trim());
export const spreadVariadic = live((...args: [LiveContext, ...any[]]) => args);
export const spreadDestructTyped = live((...[ctx, a]: [LiveContext, string]) => (ctx.user?.id ?? '') + a.trim());
export const wide = live((ctx, p1: number, p2: number, p3: number, p4: number, p5: number, p6: number, p7: number, p8: number, p9: number, p10: number, p11: number, p12: number, p13: number, p14: number, p15: number, p16: number, p17 = 42) => p1 + p17);
function overloaded(ctx: LiveContext, a: string): number;
function overloaded(ctx: LiveContext, a: number): string;
function overloaded(ctx: LiveContext, a: string | number): number | string { return typeof a === 'string' ? a.length : String(a); }
export const over = live(overloaded);
export const generic = live(<T extends string>(ctx: LiveContext, value: T) => value);
declare const context: LiveContext;
// @ts-expect-error the server export keeps the default's type
inline(context, 'a', 'b');
`);
		source(root, 'notes.js', `
import { live } from 'svelte-realtime/server';
/** @param {import('svelte-realtime/server').LiveContext} ctx
 * @param {string} title */
function add(ctx, title) { return { title }; }
export const addNote = live(add);
export const offset = live((ctx, n = 1) => n + 1);
export const total = live.stream('total', () => 1);
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { addTodo, whoOwns, countTodos, rename, save, write, feed, groups, paged, rows, byTag, reports, edits, stats, search, tags, derived, alerts } from '$live/nested/todos';
import { increment, counter, owners, mode } from '$live/counter';
import { named, inline, inferred, annotated, mixed, optional, page as getPage, total as sum, join, spreadTyped, spreadVariadic, spreadDestructTyped, wide, over, generic } from '$live/defaults';
// @ts-expect-error the type alias for the server module is private
import type { __Live } from '$live/counter';
import { addNote, offset, total } from '$live/notes';
const sums: number[] = [await named('a'), await named('a', 3), await inline('a'), await inline('a', 3)];
const mixedResult: number = await mixed(undefined, 'hi');
const optResult: number = await optional();
const spreadStr: string = await spreadTyped('ok');
const spreadVar = await spreadVariadic('a', 1, true);
const spreadVarEmpty = await spreadVariadic();
const spreadDestructStr: string = await spreadDestructTyped('ok');
const wideResult: number = await wide(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16);
const wideExplicit: number = await wide(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 7);
const overNum: number = await over('a');
const overStr: string = await over(1);
const genVal = await generic('x');
void [sums, mixedResult, optResult, spreadStr, spreadVar, spreadVarEmpty, spreadDestructStr, wideResult, wideExplicit, overNum, overStr, genVal];
inferred(); inferred(3); annotated(); annotated(2); optional('x', 2); spreadTyped('ok', 1);
// @ts-expect-error annotated leading rest tuple checks first client argument
spreadTyped(123);
// @ts-expect-error annotated destructured rest tuple checks first client argument
spreadDestructTyped(123);
getPage(); getPage({ limit: 2 });
// @ts-expect-error a destructured default keeps its field type
getPage({ limit: '2' });
sum(); sum(1, 2); join('prefix'); join('prefix', 'one', 'two');
// @ts-expect-error the named handler defaults to a number
named('a', 'b');
// @ts-expect-error the inline handler defaults to a number
inline('a', 'b');
// @ts-expect-error inferring the context preserves the default
inferred('b');
// @ts-expect-error the result of the named handler is numeric
(await named('a')).toUpperCase();
// @ts-expect-error the inline sum is numeric
(await inline('a')).toUpperCase();
// @ts-expect-error the explicit union takes precedence over the initializer
annotated(3);
// @ts-expect-error default before required string stays numeric
mixed('bad', 'hi');
// @ts-expect-error optional followed by default keeps numeric type
optional('x', 'bad');
// @ts-expect-error arity 17 default stays numeric
wide(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 'bad');
// @ts-expect-error numeric rest arguments
sum('a');
// @ts-expect-error rest arguments after a required string
join('prefix', 2);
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
const given: string[] = ['1'];
await paged.load({}, { args: given }); await counter.load({}, { args: ['unused'] });
search(); search('item', 2); tags('name', 'a', 'b');
await search.load({}, { args: ['item', 2] });
await stats.load({}, { args: [1] });
derived('room'); alerts(1); addNote('Title').then(note => note); total.subscribe(n => n);
// @ts-expect-error a local alias retains the real field names
todo.titel;
// @ts-expect-error imported types stay in scope
owner.email;
// @ts-expect-error context is absent
addTodo({}, 'One');
// @ts-expect-error the default after a required argument is numeric
addTodo('One', 'two');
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
// @ts-expect-error a loader-only parameter is checked on direct loads
edits.load({}, { args: ['1', 42] });
// The topic decides the arguments it names, whatever the loader adds.
tags('name', 'c'); rows(42); byTag('staff', '2'); reports('id');
// @ts-expect-error the topic types its own position
byTag(1, 2);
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
const next: number = await offset();
void next;
// @ts-expect-error JavaScript defaults are inferred with allowJs
offset('1');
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

	it('preserves unannotated optional, mixed default, and spread handlers in JS and non-strict TS without narrowing to never', () => {
		const root = fixture();
		source(root, 'loose.ts', `
import { live } from 'svelte-realtime/server';
export const opt = live((ctx, a?) => a?.trim());
export const mixed = live((ctx, a = 5, extra) => extra.trim().length + a);
export const spread = live((...args) => args);
export const spreadDestruct = live((...[ctx, a]) => a);
`);
		source(root, 'loosejs.js', `
import { live } from 'svelte-realtime/server';
export const optJs = live((ctx, a) => a?.trim());
export const mixedJs = live((ctx, a = 5, extra) => extra.trim().length + a);
export const spreadJs = live((...args) => args);
export const spreadDestructJs = live((...[ctx, a]) => a);
export const defaultJs = live((ctx, n = 1) => n + 1);
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { opt, mixed, spread, spreadDestruct } from '$live/loose';
import { optJs, mixedJs, spreadJs, spreadDestructJs, defaultJs } from '$live/loosejs';
opt(); opt('ok');
mixed(undefined, 'ok'); mixed(3, 'ok');
spread('a', 1, true);
spreadDestruct('ok');
optJs(); optJs('ok');
mixedJs(undefined, 'ok'); mixedJs(3, 'ok');
spreadJs('a', 1, true);
spreadDestructJs('ok');
const n: number = await defaultJs();
const n2: number = await defaultJs(4);
void [n, n2];
// @ts-expect-error mixed default stays numeric in non-strict TS
mixed('bad', 'ok');
// @ts-expect-error mixed default stays numeric in JS
mixedJs('bad', 'ok');
// @ts-expect-error default stays numeric in JS
defaultJs('bad');
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root, 'src/live', { strict: false, allowJs: true, checkJs: false })).toEqual([]);
	}, 60000);

	it('preserves JS unannotated spread and default handlers when allowJs is enabled with checkJs disabled under strict mode', () => {
		const root = fixture();
		source(root, 'jsdefaults.js', `
import { live } from 'svelte-realtime/server';
export const optJs = live((ctx, a) => a?.trim());
export const mixedJs = live((ctx, a = 5, extra) => extra.trim().length + a);
export const spreadJs = live((...args) => args);
export const spreadDestructJs = live((...[ctx, a]) => a);
export const defaultJs = live((ctx, n = 1) => n + 1);
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { optJs, mixedJs, spreadJs, spreadDestructJs, defaultJs } from '$live/jsdefaults';
optJs(); optJs('ok');
mixedJs(undefined, 'ok'); mixedJs(3, 'ok');
spreadJs('a', 1, true);
spreadDestructJs('ok');
const n: number = await defaultJs();
const n2: number = await defaultJs(4);
void [n, n2];
// @ts-expect-error mixed default stays numeric in JS under strict consumer
mixedJs('bad', 'ok');
// @ts-expect-error default stays numeric in JS under strict consumer
defaultJs('bad');
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root, 'src/live', { strict: true, allowJs: true, checkJs: false })).toEqual([]);
	}, 60000);

	it('keeps optional topic arguments and separates the store value from the direct load result', () => {
		const root = fixture();
		source(root, 'feed.ts', `
import { live, pipe } from 'svelte-realtime/server';
type Post = { id: string; title: string };
declare function list(options: { limit: number; after: unknown }): Promise<Post[]>;
export const posts = live.stream('posts', async (ctx) => {
  const limit = 20;
  const rows = await list({ limit: limit + 1, after: ctx.cursor });
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const cursor = data.length > 0 ? data[data.length - 1].id : null;
  return { data, hasMore, cursor };
}, { merge: 'crud', key: 'id' });
export const feed = live.stream((ctx, id?: string) => 'feed:' + id, async (ctx, id) => [id]);
export const paged = live.stream((ctx, org: string, page: number = 1) => org + page, async (ctx, org, page) => [page]);
export const defaults = live.stream((ctx, page = 1) => 'page:' + page, async (ctx, page) => [page]);
export const tags = live.stream((ctx, ...ids: string[]) => ids.join(), async (ctx, first) => [first]);
export const preview = live.stream((ctx, id) => 'preview:' + id, (ctx, id?: string) => id);
export const summaries = live.stream('summaries', () => ({ data: [{ id: 1 }], hasMore: false }), {
  transform: row => ({ title: String(row.id) })
});
export const flag = live.stream('flag', () => 1, { merge: 'set', transform: n => String(n) });
export const joined = pipe(live.stream('joined', () => [{ id: 1 }]), pipe.join('id', async () => 'name', 'authorName'));
export const online = live.stream('online', async () => [], { merge: 'presence' });
export const banner = live.stream('banner', () => null, { merge: 'set' });
export const selection = live.stream('selection', (): Post | null => null, { merge: 'set' });
export const lobby = live.stream('lobby', () => ({}), { merge: 'set' });
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { posts, feed, paged, defaults, tags, preview, summaries, flag, joined, online, banner, lobby, selection } from '$live/feed';
feed(); feed('a'); paged('org'); defaults(); tags(); preview('a');
await feed.load({}, { args: [] });
await paged.load({}, { args: ['org'] });
// @ts-expect-error a topic argument stays typed when optional
feed(1);
// @ts-expect-error the required position before the default is preserved
paged();
// @ts-expect-error the default is numeric
paged('org', 'page');
// @ts-expect-error a typed rest parameter constrains the first position
tags(1);
for (const post of posts.current ?? []) post.title.toUpperCase();
posts.subscribe(rows => rows?.map(row => row.id));
const page = await posts.load({});
page.data[0].title.toUpperCase();
page.hasMore;
// @ts-expect-error the store receives only the rows
posts.current?.hasMore;
// @ts-expect-error the row type survives pagination
posts.current?.[0].title.toFixed();
summaries.current?.[0].title.toUpperCase();
(await summaries.load({})).data[0].title.toUpperCase();
// @ts-expect-error the transform omitted the original id
summaries.current?.[0].id;
// @ts-expect-error the projection also applies to direct loads
(await summaries.load({})).data[0].id;
flag.current?.toUpperCase();
// @ts-expect-error a projected scalar is no longer numeric
flag.current?.toFixed();
joined.current?.[0].authorName;
online.current?.[0].name;
banner.current?.text;
lobby.current?.state;
// @ts-expect-error a nullable row still has a known shape
selection.current?.missing;
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root)).toEqual([]);
	}, 60000);

	it('types a value as JSON delivers it, or as any where the types cannot tell', () => {
		const root = fixture();
		source(root, 'wire.ts', `
import { live, pipe, type PipeTransform, type StreamOptions, type LiveContext } from 'svelte-realtime/server';
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Tree = { id: string; kids: Tree[] };
type Id = string & { readonly __brand: 'Id' };
class Money { #cents = 1; constructor(public currency: string) {} }
type Row = { id: Id; at: Date; tags: Set<string>; money: Money; size: [number, string]; tree: Tree; json: Json;
  when: Date | null; note?: string; kind: { type: 'a'; a: number } | { type: 'b'; b: Date } };
declare function list(): Promise<Row[]>;
declare const shared: StreamOptions;
export const getRow = live(async () => (await list())[0]);
export const save = live(async () => {});
export const rows = live.stream('rows', list);
export const pages = live.stream('pages', async (ctx) => ctx.user ? { data: await list(), hasMore: true } : { data: [], hasMore: false });
export const board = live.stream('board', async () => ({ user: null, cards: [], open: true }), { merge: 'set' });
export const totals = live.derived(['rows'], async () => ({ count: 1, at: new Date() }));
export const authors = pipe(live.stream('authors', list), pipe.sort('id'), pipe.join('id', async () => ({ name: 'x' }), 'author'), pipe.limit(3));
export const named = pipe(live.stream('named', list, { transform: row => ({ label: String(row.id) }) }), pipe.join('id', async () => 1, 'extra'));
const pick: PipeTransform = { transformInit: data => data.map(row => row.id) };
export const picked = pipe(live.stream('picked', list), pick);
export const masked = live.stream('masked', list, { piiRedact: { fields: { money: 'mask' } } });
export const redacted = live.stream('redacted', list, { piiRedact: data => data });
export const configured = live.stream('configured', list, shared);
function find(ctx: LiveContext, id: string): { id: string }; function find(ctx: LiveContext, ids: string[], limit: number): number;
function find(ctx: LiveContext, id: any): any { return id; }
export const lookup = live(find);
export const echo = live(async <T extends { id: string }>(ctx: LiveContext, value: T) => value);
export const search = live(async (ctx, cursor = null, tags = []) => ({ cursor, tags }));
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { getRow, save, rows, pages, board, totals, authors, named, picked, masked, redacted, configured, lookup, echo, search } from '$live/wire';
const row = await getRow();
const day: string = row.at.slice(0, 10);
row.tags.anything; row.money.anything; row.when?.slice(0, 4);
const size: [number, string] = row.size;
const deep: string = row.tree.kids[0].kids[0].id;
if (row.kind.type === 'a') row.kind.a.toFixed(); else row.kind.b.slice(0, 10);
// @ts-expect-error the fields JSON keeps stay typed
row.missing;
// @ts-expect-error a branded string keeps its brand
const id: typeof row.id = 'plain';
// @ts-expect-error nothing is returned
(await save()).ok;
rows.current?.[0].at.slice(0, 10);
(await rows.load({}))[0].at.getTime();
pages.current?.[0].tree.id;
// @ts-expect-error an empty first page does not hide the row type
pages.current?.[0].missing;
board.current?.user.name; board.current?.cards[0].title;
// @ts-expect-error the rest of the first value is known
board.current?.open.length;
totals.current?.at.slice(0, 10); totals.current?.count.toFixed();
authors.current?.[0].author.name.toUpperCase();
// @ts-expect-error the joined field has the type of its resolver
authors.current?.[0].author.missing;
named.current?.[0].label.toUpperCase();
// @ts-expect-error the stream transform runs after the pipe
named.current?.[0].extra;
picked.current?.[0].anything; masked.current?.[0].money.length; redacted.current?.[0].anything; configured.current?.[0].anything;
if (rows.current && 'error' in rows.current) rows.current.error.code; else rows.current?.map(r => r.id);
const one: { id: string } = await lookup('a');
const many: number = await lookup(['a'], 2);
// @ts-expect-error the limit belongs to the other overload
lookup('a', 2);
(await echo({ id: 'a', name: 'b' })).name;
search(); search('next', ['a']);
const hydrated = rows.hydrate(await rows.load({}));
hydrated.current.length;
await rows.mutate(() => save(), current => current.filter(r => r.id !== 'a'));
await rows.mutate(() => save(), current => [...current, { id: 'temporary' }]);
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root)).toEqual([]);
	}, 60000);

	it.each([['ts', true], ['ts', false], ['js', true], ['js', false]])('keeps documented application code compiling with a .%s live module and strict=%s', (extension, strict) => {
		const root = fixture();
		writeFileSync(join(root, 'app.d.ts'), `
interface Row { id: string; text: string; title: string; status: string; qty: number; createdAt: Date }
interface Table { all(): Promise<Row[]>; list(options: any): Promise<Row[]>; insert(row: any): Promise<Row>; count(): Promise<number> }
declare const db: Record<'todos' | 'posts' | 'messages' | 'orders' | 'beta', Table>;
`);
		source(root, 'todos.' + extension, `
import { live } from 'svelte-realtime/server';
export const todos = live.stream('todos', async (ctx) => {
  return db.todos.all();
}, { merge: 'crud', key: 'id' });
export const addTodo = live(async (ctx, text) => {
  const todo = await db.todos.insert({ text });
  ctx.publish('todos', 'created', todo);
  return todo;
});
`);
		source(root, 'feed.' + extension, `
import { live, pipe } from 'svelte-realtime/server';
export const posts = live.stream('posts', async (ctx) => {
  const limit = 20;
  const rows = await db.posts.list({ limit: limit + 1, after: ctx.cursor });
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const cursor = data.length > 0 ? data[data.length - 1].id : null;
  return { data, hasMore, cursor };
}, { merge: 'crud', key: 'id' });
export const presence = live.stream(
  (ctx, roomId) => 'presence:' + roomId,
  async (ctx, roomId) => [],
  { merge: 'presence' }
);
export const auditFeed = live.stream(
  (ctx, orgId) => 'audit:' + orgId,
  async (ctx, orgId) => db.messages.list({ orgId }),
  { merge: 'crud', key: 'id', transform: (row) => ({ id: row.record_id, op: row.operation, at: row.changed_at }) }
);
export const notes = pipe(
  live.stream('notes', async (ctx) => db.messages.all(), { merge: 'crud', key: 'id' }),
  pipe.filter((ctx, item) => !item.dismissed),
  pipe.join('authorId', async (id) => 'name', 'authorName')
);
export const orders = live.stream('orders', async (ctx) => db.orders.all());
export const stats = live.derived(['orders'], async () => ({ totalOrders: await db.orders.count() }));
export const betaFeed = live.gate(
  (ctx) => ctx.user?.flags?.includes('beta'),
  live.stream('beta-feed', async (ctx) => db.beta.list(50), { merge: 'latest' })
);
export const uploadAvatar = live.binary(async (ctx, buffer, filename) => ({ url: filename }));
`);
		writeFileSync(join(root, 'consumer.ts'), `
/// <reference path="./app.d.ts" />
import { batch, combine } from 'svelte-realtime/client';
import { todos, addTodo, empty } from '$live/todos';
import { posts, presence, auditFeed, notes, orders, stats, betaFeed, uploadAvatar } from '$live/feed';
declare const data: any;
for (const todo of todos.current ?? []) todo.createdAt.slice(0, 10) + todo.text;
const items = (todos.current ?? empty.current ?? []).filter((todo: { status: string }) => todo.status);
const hydrated = todos.hydrate(data.todos);
for (const todo of hydrated.current) todo.title;
todos.optimistic('created', { id: 'a', text: 'b' });
await todos.mutate(() => addTodo('a'), current => [...current, { id: 'a', text: 'b' }]);
await todos.mutate(() => addTodo('a'), { event: 'created', data: { id: 'a' } });
for (const post of posts.current ?? []) post.title;
if (posts.hasMore) await posts.loadMore();
for (const user of presence('room').current ?? []) user.name;
for (const row of auditFeed('org').current ?? []) row.op;
for (const note of notes.current ?? []) note.authorName;
const dashboard = combine(orders, stats, (o, s) => ({ pending: o?.filter(x => x.status === 'pending').length ?? 0, total: s?.totalOrders }));
dashboard.current.pending;
for (const item of betaFeed.when(true).current ?? []) item.title;
const { url } = await uploadAvatar(new ArrayBuffer(1), 'me.png');
const [first, second] = await batch(() => [addTodo('a'), addTodo('b')]);
first.id + second.text + url + items.length;
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root, 'src/live', { allowJs: true, checkJs: true, strict })
			// Unannotated handler parameters are the application's own choice.
			.filter(d => d.code !== 7006 && d.code !== 7031)).toEqual([]);
	}, 60000);

	it.each([true, false])('normalizes object-spread unions and untyped array fallback unions in JS live modules (strict=%s)', (strict) => {
		const root = fixture();
		source(root, 'unions.js', `
import { live } from 'svelte-realtime/server';
function failure(code) {
  if (code === 1) return { kind: 'offline', code: 'OFFLINE', error: 'offline' };
  return { kind: 'error', code: 'FAILED', error: 'failed' };
}
export const state = live(async (ctx, active) => {
  const base = { id: ctx.user?.id ?? null };
  if (!active) return { ...base, running: false };
  return { ...base, running: true, seed: 42, dropRate: 0.25 };
});
export const send = live(async (ctx, mode) => {
  if (mode === 1) return { ok: true, scheduled: true, fireAt: Date.now() };
  if (mode === 2) return { ok: false, ...failure(1), via: 'push' };
  return { ok: true, ack: 'done', via: 'push' };
});
/** @returns {Promise<any[][]>} */
async function pgRows() { return []; }
function memRows() { return [{ board_id: '1', title: 'Board', last_activity: '2026-01-01' }]; }
const listBoards = Math.random() > 0.5 ? pgRows : memRows;
export const boards = live.stream('boards', async () => listBoards(), { merge: 'crud', key: 'board_id' });

/** @returns {Promise<any[]>} */
async function pgRow() { return []; }
function memRow() { return { board_id: '1', background: '#fff' }; }
const getBoard = Math.random() > 0.5 ? pgRow : memRow;
export const settings = live.stream((ctx, id) => 's:' + id, async () => getBoard(), { merge: 'set' });
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { state, send, boards, settings } from '$live/unions';
async function check() {
  const s = await state(true);
  if (s.running) { String(s.seed); const d: number | undefined = s.dropRate; void d; }
  // @ts-expect-error undeclared keys stay rejected on object unions
  s.missing;
  const res = await send(1);
  if (res.scheduled) { const at: number | undefined = res.fireAt; void at; }
  else if (res.ok) { const ack: string | undefined = res.ack; void ack; }
  else { const err: string | undefined = res.error; const kind: string | undefined = res.kind; void err; void kind; }
  // @ts-expect-error undeclared keys stay rejected on multi-branch unions
  res.missing;
  const list = boards.current;
  if (list) [...list].sort((a, b) => a.board_id.localeCompare(b.board_id));
  const bg = settings('1').current?.background;
  void bg;
}
void check;
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root, 'src/live', { allowJs: true, checkJs: false, strict })).toEqual([]);
	}, 60000);

	it('preserves strict TS narrowing, paginated .load() types, recursive/optional tuples, and Record compatibility', () => {
		const root = fixture();
		source(root, 'strict-shapes.ts', `
import { live } from 'svelte-realtime/server';
export const branchy = live(async (ctx, ok: boolean) => {
  if (ok) return { ok: true as const, id: 123 };
  return { ok: false as const, error: 'failed' };
});
type DictOrFixed = { kind: 'dict'; [k: string]: string } | { kind: 'fixed'; id: number };
export const df = live.stream('df', async (): Promise<DictOrFixed> => ({ kind: 'fixed', id: 1 }));
type Shape = { radius: number } | { width: number; height: number };
export const getShape = live((): Shape => ({ radius: 1 }));
type ApiRes = { ok: true; data: string } | { ok: false; error: string };
export const callApi = live((): ApiRes => ({ ok: true, data: 'hi' }));
export const paged = live.stream('pc', async (ctx) => {
  if (ctx.cursor) return { data: [{ id: '1', at: new Date() }], hasMore: true, cursor: 'next' };
  return { data: [], hasMore: false, cursor: null };
});
type DeepTuple = [number, DeepTuple?];
export const dt = live.stream('dt', (): DeepTuple => [1]);
export const optTuple = live((): [number?, string?] => []);
type Obj = { a: number; b: string };
export const sObj = live.stream('obj', async (): Promise<Obj> => ({ a: 1, b: 'hi' }));
export const roList = live.stream('ro', async (): Promise<readonly { id: string }[]> => []);
export const nullableList = live.stream('nl', async (): Promise<{ id: string }[] | null> => null);
type Author = { id: string; name: string };
type Comment = { id: string; text: string; author: Author };
type Card = { id: string; title: string; comments: Comment[] };
type Column = { id: string; cards: Card[] };
type Board = { id: string; columns: Column[] };
export const deepBoards = live.stream('deep', async (): Promise<Board[]> => []);
type Tree = { id: string; kids: Tree[] };
export const deepTree = live.stream('tree', async (): Promise<Tree> => ({ id: 'root', kids: [] }));
`);
		source(root, 'js-narrow.js', `
import { live } from 'svelte-realtime/server';
export const send = live(async (ctx, mode) => {
  if (mode === 1) return { ok: true, scheduled: true, fireAt: Date.now() };
  return { ok: true, ack: 'done' };
});
export const spreadState = live(async (ctx, active) => {
  const base = { id: ctx.user?.id ?? null };
  if (!active) return { ...base, running: false };
  return { ...base, running: true, seed: 42, dropRate: 0.25 };
});
`);
		writeFileSync(join(root, 'consumer.ts'), `
import { branchy, df, getShape, callApi, paged, dt, optTuple, sObj, roList, nullableList, deepBoards, deepTree } from '$live/strict-shapes';
import { send, spreadState } from '$live/js-narrow';
async function verify() {
  const br = await branchy(true);
  if (br.ok) {
    const id: number = br.id;
    const err: undefined = br.error;
    // @ts-expect-error synthesized undefined stays undefined, not any
    const bad: string = br.error;
    void id; void err; void bad;
  } else {
    const err: string = br.error;
    const id: undefined = br.id;
    void err; void id;
  }
  const jsRes = await send(1);
  // @ts-expect-error JS union field keeps its number | undefined type instead of any
  const bogus: string = jsRes.fireAt;
  void bogus;

  df.hydrate({ kind: 'fixed', id: 1 });
  const dfv = df.current;
  if (dfv && !('error' in dfv) && dfv.kind === 'fixed') {
    const id: number = dfv.id;
    // @ts-expect-error fixed branch does not inherit sibling index signature
    dfv.missing;
    void id;
  }

  const shape = await getShape();
  if ('radius' in shape) { const r: number = shape.radius; void r; }
  const apiRes = await callApi();
  if ('error' in apiRes) { const e: string = apiRes.error; void e; }

  const loaded = await paged.load({});
  const firstId: string = loaded.data[0].id;
  const firstTime: number = loaded.data[0].at.getTime();
  // @ts-expect-error loaded.data keeps row shape instead of collapsing to any[]
  loaded.data[0].missing;
  // @ts-expect-error loaded.cursor stays string | null instead of any
  const badCursor: number = loaded.cursor;
  void firstId; void firstTime; void badCursor;

  const dtv = dt.current;
  if (dtv && !('error' in dtv)) { const n: number = dtv[0]; void n; }
  const ot = await optTuple();
  const n0: number | undefined = ot[0];
  // @ts-expect-error optional tuple element keeps number | undefined
  const badOt: string = ot[0];
  void n0; void badOt;

  const objVal = sObj.current;
  if (objVal) { const rec: Record<string, unknown> = objVal; void rec; }

  const loadedRo = await roList.load({});
  // @ts-expect-error readonly array stays readonly on .load()
  loadedRo.push({ id: '2' });
  const mapped = roList.map(item => item.id);
  const firstMapped: string = mapped.current[0];
  void firstMapped;
  const nullableMapped = nullableList.map(item => item.id);
  const firstNullableMapped: string = nullableMapped.current[0];
  void firstNullableMapped;

  // Deep object/array hierarchies and recursive trees stay typed past 4 levels
  const db = deepBoards.current;
  if (db && !('error' in db)) {
    const authorName: string = db[0].columns[0].cards[0].comments[0].author.name;
    // @ts-expect-error deep author stays typed, not any
    db[0].columns[0].cards[0].comments[0].author.typo;
    void authorName;
  }
  const tr = deepTree.current;
  if (tr && !('error' in tr)) {
    const deepId: string = tr.kids[0].kids[0].kids[0].kids[0].kids[0].id;
    // @ts-expect-error recursive tree stays typed past 4 levels
    const badDeepId: number = tr.kids[0].kids[0].kids[0].kids[0].id;
    void deepId; void badDeepId;
  }

  // JS spread union stays assignable under exactOptionalPropertyTypes: true
  const st = await spreadState(true);
  const typedState: { id: any; running: boolean; seed?: number; dropRate?: number } = st;
  void typedState;
}
void verify;
`);
		realtime.generateTypes({ root });
		expect(diagnostics(root, 'src/live', { allowJs: true, checkJs: false, strict: true, exactOptionalPropertyTypes: true })).toEqual([]);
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
    reset: () => true, touch: () => ({ at: new Date(), count: 1 }),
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
board.touch('b').then(result => result.at.slice(0, 10) + result.count.toFixed());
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
		execFileSync('tar', ['-xzf', packed.filename, '-C', 'node_modules/svelte-realtime', '--strip-components=1'], { cwd: root });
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

it('preserves types for wrapped uploads, dynamic derived streams, and smooth/doc namespaces without index-signature erasure', { timeout: 30000 }, () => {
	const root = fixture();
	source(root, 'surfaces.ts', `
import { live } from 'svelte-realtime/server';
export const avatar = live.public(
	live.scoped(
		live.access.owner(),
		live.rateLimit(
			{ points: 5, window: 60000 },
			live.lock(
				(_ctx, name) => 'avatar:' + name,
				live.idempotent(
					{ keyFrom: (_ctx, name) => name },
					live.upload(async (ctx, name: string, size: number) => ({ id: ctx.upload.id, name, size }))
				)
			)
		)
	)
);
export const summary = live.derived(
	(orgId: string) => ['orders:' + orgId],
	async (ctx, orgId) => ({ orgId, user: String(ctx.user), total: 42 })
);
export const players = live.smooth({
	topic: 'players',
	apply: (state: { x: number }, cmd: { dx: number }) => ({ x: state.x + cmd.dx }),
	initial: { x: 0 }
});
export const notes = live.doc({ topic: 'notes' });
export const settings = live.map({ topic: 'settings' });
export const items = live.array({ topic: 'items' });
`);
	writeFileSync(join(root, 'consumer.ts'), `
import { avatar, summary, players, notes, settings, items } from '$live/surfaces';

const handle = avatar(new ArrayBuffer(8), 'me.png', 8);
const uploaded: { id: string; name: string; size: number } = await handle;
handle.cancel();
// @ts-expect-error wrapped upload retains typed extra arguments
avatar(new ArrayBuffer(8), 123, 'bad');
// @ts-expect-error wrapped upload retains typed result shape
uploaded.missing;

const derivedStore = summary('acme');
const total: number | undefined = derivedStore.current?.total;
void total;
// @ts-expect-error dynamic derived keeps source factory argument types
summary(123);
// @ts-expect-error dynamic derived keeps inferred value shape
derivedStore.current?.nonexistent;

void players._command;
void players._sync;
void players._center;
void players._action;
void players._shoot;
void players.status;
void players.smooth;
// @ts-expect-error live.smooth namespace has no catch-all index signature
players.nonExistentMember;

void notes._sync;
void notes._update;
void notes._close;
void notes.doc();
// @ts-expect-error live.doc namespace has no catch-all index signature
notes.nonExistentMember;

void settings.map();
// @ts-expect-error live.map namespace has no catch-all index signature
settings.nonExistentMember;

void items.array();
// @ts-expect-error live.array namespace has no catch-all index signature
items.nonExistentMember;
`);
	realtime.generateTypes({ root });
	expect(diagnostics(root)).toEqual([]);
});

it('preserves five or more string-literal overloads and falls back safely beyond the twelve-overload window', { timeout: 30000 }, () => {
	const root = fixture();
	source(root, 'overloads.ts', `
import { live, type LiveContext } from 'svelte-realtime/server';

function getCodeImpl(ctx: LiveContext, key: 'first'): Promise<1>;
function getCodeImpl(ctx: LiveContext, key: 'second'): Promise<2>;
function getCodeImpl(ctx: LiveContext, key: 'third'): Promise<3>;
function getCodeImpl(ctx: LiveContext, key: 'fourth'): Promise<4>;
function getCodeImpl(ctx: LiveContext, key: 'fifth'): Promise<5>;
function getCodeImpl(_ctx: LiveContext, key: string): Promise<number> {
	return Promise.resolve(key.length);
}
export const getCode = live(getCodeImpl);

function manyImpl(ctx: LiveContext, key: 'k1'): Promise<1>;
function manyImpl(ctx: LiveContext, key: 'k2'): Promise<2>;
function manyImpl(ctx: LiveContext, key: 'k3'): Promise<3>;
function manyImpl(ctx: LiveContext, key: 'k4'): Promise<4>;
function manyImpl(ctx: LiveContext, key: 'k5'): Promise<5>;
function manyImpl(ctx: LiveContext, key: 'k6'): Promise<6>;
function manyImpl(ctx: LiveContext, key: 'k7'): Promise<7>;
function manyImpl(ctx: LiveContext, key: 'k8'): Promise<8>;
function manyImpl(ctx: LiveContext, key: 'k9'): Promise<9>;
function manyImpl(ctx: LiveContext, key: 'k10'): Promise<10>;
function manyImpl(ctx: LiveContext, key: 'k11'): Promise<11>;
function manyImpl(ctx: LiveContext, key: 'k12'): Promise<12>;
function manyImpl(ctx: LiveContext, key: 'k13'): Promise<13>;
function manyImpl(_ctx: LiveContext, key: string): Promise<number> {
	return Promise.resolve(key.length);
}
export const many = live(manyImpl);

function zeroCtxImpl(): Promise<1>;
function zeroCtxImpl(ctx: LiveContext, key: 'a'): Promise<2>;
function zeroCtxImpl(_ctx?: LiveContext, _key?: string): Promise<number> {
	return Promise.resolve(1);
}
export const zeroCtx = live(zeroCtxImpl);
`);
	writeFileSync(join(root, 'consumer.ts'), `
import { getCode, many, zeroCtx } from '$live/overloads';

const a: 1 = await getCode('first');
const b: 2 = await getCode('second');
const c: 3 = await getCode('third');
const d: 4 = await getCode('fourth');
const e: 5 = await getCode('fifth');
void [a, b, c, d, e];
// @ts-expect-error sixth literal is not a valid overload
await getCode('sixth');

// Beyond the twelve-overload inference window, earlier overloads fail closed
// rather than widening to any, while trailing twelve overloads retain exact types.
// @ts-expect-error first signature beyond the twelve-overload window fails closed
await many('k1');
// @ts-expect-error malformed argument is rejected even when overloads overflow
await many('bogus');
// @ts-expect-error numeric argument is rejected even when overloads overflow
await many(123);
const second: 2 = await many('k2');
// @ts-expect-error k2 resolves to exact literal 2, not any
const wrongSecond: string = await many('k2');
const last: 13 = await many('k13');
// @ts-expect-error k13 resolves to exact literal 13, not any
const wrongLast: 12 = await many('k13');
void [second, wrongSecond, last, wrongLast];

// Zero-argument overload does not falsely trigger overflow fallback.
const z1: 1 = await zeroCtx();
const z2: 2 = await zeroCtx('a');
void [z1, z2];
// @ts-expect-error invalid argument is still rejected on zero-arg overloaded handler
await zeroCtx('invalid');
`);
	realtime.generateTypes({ root });
	expect(diagnostics(root)).toEqual([]);
});

it('preserves JSDoc overloads, enforces validator schema constraints and wire inputs (defaults/null), and emits multiplayer rooms + RPC helpers', { timeout: 30000 }, () => {
	const root = fixture();
	source(root, 'jsdoc-overloads.js', `
import { live } from 'svelte-realtime/server';

/**
 * @overload
 * @param {import('svelte-realtime/server').LiveContext} ctx
 * @param {'name'} key
 * @returns {Promise<string>}
 */
/**
 * @overload
 * @param {import('svelte-realtime/server').LiveContext} ctx
 * @param {'age'} key
 * @returns {Promise<number>}
 */
/**
 * @param {import('svelte-realtime/server').LiveContext} _ctx
 * @param {'name' | 'age'} key
 * @returns {Promise<string | number>}
 */
async function readImpl(_ctx, key) {
	return key === 'name' ? 'Ada' : 36;
}

export const read = live(readImpl);
`);
	source(root, 'validated-and-helpers.ts', `
import { live, type LiveContext, type StreamOptions, type UploadContext } from 'svelte-realtime/server';

type StdSchema<In, Out = In> = {
	readonly '~standard': {
		readonly version: 1;
		readonly vendor: 'test';
		readonly validate: (value: unknown) => { readonly value: Out };
		readonly types?: { readonly input: In; readonly output: Out };
	};
};

const defaultNumSchema = {
	'~standard': {
		version: 1 as const,
		vendor: 'test' as const,
		validate: (v: unknown) => ({ value: v === undefined ? 42 : Number(v) })
	}
} as StdSchema<number | undefined, number>;

const nullOnlySchema = {
	'~standard': {
		version: 1 as const,
		vendor: 'test' as const,
		validate: (_v: unknown) => ({ value: null })
	}
} as StdSchema<null, null>;

const optionalNullSchema = {
	'~standard': {
		version: 1 as const,
		vendor: 'test' as const,
		validate: (_v: unknown) => ({ value: null })
	}
} as StdSchema<null | undefined, null>;

export const withDefault = live.validated(defaultNumSchema, async (_ctx: LiveContext, n: number) => n);
export const onlyNull = live.validated(nullOnlySchema, async (_ctx: LiveContext, v: null) => v === null);
export const optNull = live.validated(optionalNullSchema, async (_ctx: LiveContext, v: null) => v === null);
export const addTodo = live(async (_ctx: LiveContext, text: string) => ({ id: '1', text }));
export const sendBin = live.binary(async (_ctx: LiveContext, buf: ArrayBuffer, tag: string) => ({ size: buf.byteLength, tag }));
export const uploadFile = live.upload(async (_ctx: UploadContext, name: string) => ({ name }));

// Invalid validator shapes must be rejected at compile time.
// @ts-expect-error empty object is not a supported validator
export const badEmpty = live.validated({}, async (_ctx: LiveContext, v: any) => v);
// @ts-expect-error null is not a supported validator
export const badNull = live.validated(null, async (_ctx: LiveContext, v: any) => v);
// @ts-expect-error string is not a supported validator
export const badString = live.validated('zod', async (_ctx: LiveContext, v: any) => v);
// @ts-expect-error non-callable safeParse is not a supported validator
export const badShape = live.validated({ safeParse: 123 }, async (_ctx: LiveContext, v: any) => v);
// Unparameterized StreamOptions accepts a valid schema while live.stream rejects invalid args schemas.
export const validStreamOpts: StreamOptions = { args: defaultNumSchema };
// @ts-expect-error invalid stream args schema is rejected
export const badStreamArgs = live.stream('bad', async () => [], { args: {} });

export const collab = live.multiplayer({
	topic: (_ctx: LiveContext, id: string) => 'collab:' + id,
	topicArgs: 1,
	init: async (_ctx: LiveContext, _id: string) => ({ text: '' }),
	presence: (ctx: LiveContext) => ctx.user,
	cursors: true,
	reactions: true,
	typing: true,
	locks: true,
	selections: 'offset',
	actions: {
		save: async (_ctx: LiveContext, _id: string, text: string) => ({ saved: text.length })
	}
});

export const lobby = live.room({
	topic: (_ctx: LiveContext, id: string) => 'lobby:' + id,
	topicArgs: 1,
	init: async (_ctx: LiveContext, _id: string) => [],
	enumerable: true,
	actions: {
		ping: async (_ctx: LiveContext, _id: string, label: string) => ({ pong: label })
	}
});

export const arena = live.smooth({
	topic: (_ctx: LiveContext, id: string) => 'arena:' + id,
	initial: { x: 0, y: 0 },
	apply: (s: { x: number; y: number }, _cmd: { dx: number }) => s
});
`);
	writeFileSync(join(root, 'consumer.ts'), `
import { read } from '$live/jsdoc-overloads';
import { withDefault, onlyNull, optNull, addTodo, sendBin, uploadFile, collab, lobby, arena } from '$live/validated-and-helpers';

// JSDoc overloads preserved on JS modules, including .fresh, .with, .fireAndForget, .send, and .createOptimistic.
const nameVal: string = await read('name');
const ageVal: number = await read('age');
const freshName: string = await read.fresh('name');
const withAge: number = await read.with({ timeout: 5000 })('age');
read.fireAndForget('name');
read.fireAndForget('age');
read.send('name');
read.send('age');
const fakeStore = { mutate: async <T>(op: () => Promise<T>, _change: any) => op() };
const optName: string = await read.createOptimistic(fakeStore, ['name'], { event: 'set', data: 1 });
const optAge: number = await read.createOptimistic(fakeStore, ['age'], { event: 'set', data: 2 });
const curriedRead = read.createOptimistic(fakeStore, { event: 'set', data: 3 });
const curriedName: string = await curriedRead('name');
const curriedAge: number = await curriedRead('age');
void [nameVal, ageVal, freshName, withAge, optName, optAge, curriedName, curriedAge];
// @ts-expect-error invalid key rejected on JSDoc overloaded function
await read('other');
// @ts-expect-error invalid key rejected on overloaded .fireAndForget()
read.fireAndForget('other');
// @ts-expect-error invalid key rejected on overloaded .send()
read.send('other');
// @ts-expect-error invalid key rejected on overloaded .createOptimistic()
await read.createOptimistic(fakeStore, ['other'], { event: 'set', data: 1 });
// @ts-expect-error wrong return assignment rejected on JSDoc overload
const badName: number = await read('name');
void badName;

// Schema with default accepts omitted argument and rejects wrong type.
const d1: number = await withDefault();
const d2: number = await withDefault(7);
const d3: number = await withDefault(undefined);
void [d1, d2, d3];
// @ts-expect-error string is not assignable to default numeric schema
await withDefault('bad');

// Null-only schema accepts null and rejects numbers, objects, and omission.
const n1: boolean = await onlyNull(null);
void n1;
// @ts-expect-error number rejected by null-only schema
await onlyNull(42);
// @ts-expect-error object rejected by null-only schema
await onlyNull({});
// @ts-expect-error omission rejected by required null-only schema
await onlyNull();

// Optional null schema accepts omission and null, rejects numbers.
const o1: boolean = await optNull();
const o2: boolean = await optNull(null);
void [o1, o2];
// @ts-expect-error number rejected by optional null schema
await optNull(42);

// Top-level RPC helpers (.with, .fresh, .fireAndForget, .send, .createOptimistic) are typed.
const t1: { id: string; text: string } = await addTodo.fresh('hi');
const t2: { id: string; text: string } = await addTodo.with({ idempotencyKey: 'k1', timeout: 5000 })('hi');
addTodo.fireAndForget('hi');
addTodo.send('hi');
void [t1, t2];
// @ts-expect-error invalid argument rejected on .with()
await addTodo.with({ idempotencyKey: 'k1' })(123);
// @ts-expect-error invalid argument rejected on .fireAndForget()
addTodo.fireAndForget(123);
// @ts-expect-error nonexistent .batch helper is not exposed on RPC handles
addTodo.batch;
// @ts-expect-error binary RPCs do not expose .with()
sendBin.with;
// @ts-expect-error upload RPCs do not expose .fresh()
uploadFile.fresh;

// live.multiplayer emits all multiplayer members and typed RPC action helpers; non-enumerable omits rooms().
const room = collab.room('r1');
const view = collab.watch('r1');
interface ReactionPoint { x: number; y: number }
const point: ReactionPoint = { x: 1, y: 2 };
room.react('wave', point);
room.here().react('heart', point);
function sendReaction<T extends Record<string, unknown>>(metadata: T) {
	room.react('wave', metadata);
}
sendReaction({ color: 'blue' });
// @ts-expect-error metadata must be an object
room.react('wave', 'red');
// @ts-expect-error arrays are not metadata objects
room.react('wave', [1, 2]);
// @ts-expect-error callbacks are not metadata objects
room.react('wave', () => 1);
collab.identify('me');
const saveRes: { saved: number } = await collab.save.with({ idempotencyKey: 's1' })('r1', 'hello');
void [room, view, saveRes, collab.status, collab.typing, collab.locks, collab.selections, collab.reactions];
// @ts-expect-error non-enumerable multiplayer room does not expose rooms()
collab.rooms;

// Enumerable live.room emits rooms() AND typed action helpers.
const list = lobby.rooms();
const pingRes: { pong: string } = await lobby.ping.with({ timeout: 2000 })('r1', 'hi');
void [list, pingRes];

// Smooth options reject unknown typos while accepting real smooth channel options.
const sv = arena.smooth('a1', { initial: { x: 0, y: 0 }, smoothTimeMs: 50, errorThreshold: 2, cmdRate: 60 });
void sv;
// @ts-expect-error misspelled smooth option is rejected
arena.smooth('a1', { initial: { x: 0, y: 0 }, smoothTimeMss: 50 });
`);
	realtime.generateTypes({ root });
	expect(diagnostics(root, 'src/live', { allowJs: true, checkJs: true })).toEqual([]);

	// Verify allowJs: false fallback on the same JS module produces a typed Promise<any> without TS7006.
	writeFileSync(join(root, 'consumer.ts'), `
import { read } from '$live/jsdoc-overloads';
read('name').then(val => val);
read.fresh('age').then(val => val);
read.with({ timeout: 1000 })('name').then(val => val);
read.fireAndForget('name');
read.send('age');
`);
	expect(diagnostics(root, 'src/live', { allowJs: false, checkJs: false })).toEqual([]);
});

it('types uploads with live.validated and live.breaker around or inside them', () => {
	const root = fixture();
	source(root, 'uploads.ts', `
import { live, type UploadContext } from 'svelte-realtime/server';
interface StandardSchemaV1<Input = unknown, Output = Input> {
	readonly '~standard': {
		readonly version: 1;
		readonly vendor: string;
		readonly types?: { readonly input: Input; readonly output: Output } | undefined;
		readonly validate: (value: unknown) => { value: Output } | { issues: readonly unknown[] };
	};
}
declare const metaSchema: StandardSchemaV1<{ name: string; count: string }, { name: string; count: number }>;
const cb = { guard: () => () => {}, isHealthy: true, success() {}, failure() {} };

export const validatedOuter = live.validated(metaSchema, live.upload(async (ctx, meta, tag: string) => ({
	id: ctx.upload.id,
	name: meta.name,
	count: meta.count,
	tag
})));
export const validatedInner = live.upload(live.validated(metaSchema, async (ctx: UploadContext, meta, tag: string) => ({
	id: ctx.upload.id,
	name: meta.name,
	count: meta.count,
	tag
})));
export const breakerOuter = live.breaker({ breaker: cb }, live.upload(async (ctx, label: string) => ({
	id: ctx.upload.id,
	label
})));
export const breakerInner = live.upload(live.breaker({ breaker: cb }, async (ctx, label: string) => ({
	id: ctx.upload.id,
	label
})));
export const breakerValidated = live.breaker({ breaker: cb }, live.validated(metaSchema, live.upload(async (ctx, meta) => ({
	id: ctx.upload.id,
	count: meta.count
}))));
`);
	writeFileSync(join(root, 'consumer.ts'), `
import { validatedOuter, validatedInner, breakerOuter, breakerInner, breakerValidated } from '$live/uploads';
const bytes = new Uint8Array([1, 2, 3]);
const h1 = validatedOuter(bytes, { name: 'a.png', count: '3' }, 'v1');
const r1: { id: string; name: string; count: number; tag: string } = await h1;
h1.cancel();
const h2 = validatedInner(bytes, { name: 'b.png', count: '4' }, 'v2');
const r2: { id: string; name: string; count: number; tag: string } = await h2;
const h3 = breakerOuter(bytes, 'logo');
const r3: { id: string; label: string } = await h3;
const h4 = breakerInner(bytes, 'banner');
const r4: { id: string; label: string } = await h4;
const h5 = breakerValidated(bytes, { name: 'c.png', count: '5' });
const r5: { id: string; count: number } = await h5;
void [r1, r2, r3, r4, r5];
// @ts-expect-error raw schema input requires string count before transform
validatedOuter(bytes, { name: 'a.png', count: 3 }, 'v1');
// @ts-expect-error raw schema input requires string count on inner validated upload
validatedInner(bytes, { name: 'b.png', count: 4 }, 'v2');
// @ts-expect-error label must be a string
breakerOuter(bytes, 42);
// @ts-expect-error label must be a string on inner breaker upload
breakerInner(bytes, 42);
// @ts-expect-error upload handle does not expose RPC .fresh()
validatedOuter.fresh;
// @ts-expect-error upload handle does not expose RPC .with()
breakerOuter.with;
`);
	realtime.generateTypes({ root });
	expect(diagnostics(root)).toEqual([]);
}, 60000);

describe('inline live() parameters without a type', { timeout: 60000 }, () => {
	const modes = {
		'strict TypeScript': ['ts', { strict: true }],
		'strict TypeScript with implicit any': ['ts', { strict: true, noImplicitAny: false }],
		'TypeScript without strict': ['ts', { strict: false }],
		'strict JavaScript': ['js', { strict: true, allowJs: true, checkJs: true }],
		'JavaScript without strict': ['js', { strict: false, allowJs: true, checkJs: true }]
	};
	const always = Object.keys(modes);
	const strict = always.filter(mode => mode.startsWith('strict'));
	const noImplicitAny = ['strict TypeScript', 'strict JavaScript'];
	const notLooseJs = always.filter(mode => mode !== 'JavaScript without strict');
	/** Handler source, and the modes in which the upgrade guide says that it fails. */
	const forms = [
		['(...args) => args[1]', noImplicitAny],
		['(...[ctx, id]) => id', noImplicitAny],
		['(ctx, ...ids) => ids[0]', always],
		['(ctx, ...ids) => ids[0].name', always],
		['(ctx, ...[a, b]) => [a, b]', always],
		['(ctx, ...ids) => ids.length', []],
		['(ctx, { page, size } = {}) => [page, size]', always],
		['(ctx, { page = 1, size } = {}) => [page, size]', always],
		['(ctx, { page = 1, size = 20 } = {}) => [page, size]', []],
		['(ctx, opts = {}) => opts.page', notLooseJs],
		['(ctx, opts = { page: 1 }) => opts.size', notLooseJs],
		['(ctx, opts = { page: 1 }) => opts.page', []],
		['(ctx, ids = []) => ids[0].name', strict],
		['(ctx, ids = []) => ids.length', ['strict JavaScript']],
		['(ctx, filter = null) => filter.name', strict],
		['(ctx, filter = null) => filter', []],
		['(ctx, limit = 5) => limit', []]
	];
	/** The names of the files that do not compile. */
	function failing(root, extension, options, files) {
		const paths = Object.entries(files).map(([name, content]) => source(root, name + '.' + extension, content));
		const program = ts.createProgram(paths, { noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, ...options });
		return [...new Set(ts.getPreEmitDiagnostics(program).map(({ file }) => file.fileName.replace(/^.*\/|\.\w+$/g, '')))];
	}
	const guide = inventoryMarkdown(readFileSync(new URL('../docs/0.6-upgrade.md', import.meta.url), 'utf8'))
		.filter(({ section }) => section.endsWith('Inline RPC parameters without a type'));

	it.each(always)('fails and passes as the upgrade guide says in %s', mode => {
		const [extension, options] = modes[mode];
		const files = Object.fromEntries(forms.map(([handler], index) =>
			['form' + index, "import { live } from 'svelte-realtime/server';\nexport const handler = live(" + handler + ');\n']));
		const fixes = guide.filter(({ language }) => language === extension);
		expect(fixes).toHaveLength(1);
		files.fixes = fixes[0].content;
		const failed = failing(fixture(), extension, options, files);
		expect(failed.map(name => forms[name.slice(4)]?.[0] ?? name).sort())
			.toEqual(forms.filter(([, modes]) => modes.includes(mode)).map(([handler]) => handler).sort());
	});

	it('gives the client no arguments for a rest parameter without a type', () => {
		const root = fixture();
		source(root, 'calls.ts', "import { live } from 'svelte-realtime/server';\nexport const untyped = live((ctx, ...ids) => ids.length);\nexport const typed = live((ctx, ...ids: any[]) => ids.length);\n");
		writeFileSync(join(root, 'consumer.ts'), "import { typed, untyped } from '$live/calls';\ntyped(1, 2);\nuntyped();\nuntyped(1);\n");
		realtime.generateTypes({ root });
		expect(diagnostics(root, 'src/live', { types: [] })).toMatchObject([{ code: 2554, line: 4 }]);
	});
});
