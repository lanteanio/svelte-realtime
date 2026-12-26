// live.public, live.gate and live.scoped around a stream keep it a stream: the
// server answers a stream path only to a subscribe, so the generated client,
// SSR stub, registry and declarations must treat the wrapped export exactly as
// the stream it wraps.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { resolve } from 'path';
import { build } from 'vite';
import svelteRealtime from '../src/vite.js';
import { _extractFunctionTimeout, _extractStreamOptions, _liveSource } from '../src/vite/extract-options.js';
import { _fileCache, _codeCache, _warnedExports } from '../src/vite/source-cache.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';

let testRoot;
let liveDir;

function setup(files) {
	testRoot = mkdtempSync(resolve(tmpdir(), 'realtime-stream-wrappers-'));
	liveDir = resolve(testRoot, 'src/live');
	mkdirSync(liveDir, { recursive: true });
	for (const [name, content] of Object.entries(files)) writeFileSync(resolve(liveDir, name), content);
}

function createPlugin() {
	const plugin = svelteRealtime({ dir: 'src/live' });
	plugin.configResolved({ root: testRoot, build: {} });
	return plugin;
}

function code(out) {
	return typeof out === 'string' ? out : out?.code;
}

function expectRpcType(types, name) {
	const fn = `__Live["${name}"]`;
	expect(types).toContain(`export const ${name}: $Client.RpcClient<$Server.RpcOverloads<${fn}> & ((...args: $Server.RpcClientArgs<${fn}>) => Promise<$Server.LiveResult<${fn}>>)>;`);
}

function captureWarns(fn) {
	const warns = [];
	const orig = console.warn;
	console.warn = (...args) => warns.push(args.join(' '));
	try { fn(); } finally { console.warn = orig; }
	return warns;
}

/** The generated line for `name`, with the module and export name replaced. */
function lineFor(text, mod, name) {
	const line = text.split('\n').find((l) => new RegExp(`\\b${name}\\b`).test(l) && !l.startsWith('import'));
	return line?.replaceAll(mod + '/', 'M/').replace(new RegExp(`\\b${name}\\b`, 'g'), 'X');
}

const header = `import { live, guard, pipe } from 'svelte-realtime/server';\nexport const _guard = guard(() => {});\n`;

const cases = [
	['live.public(live.stream)', `live.public(live.stream('t1', async () => [], { merge: 'latest', max: 20 }))`, `live.stream('t1', async () => [], { merge: 'latest', max: 20 })`],
	['live.public(dynamic live.stream)', `live.public(live.stream((ctx, id) => 'd:' + id, async (ctx, id) => [], { key: 'slug' }))`, `live.stream((ctx, id) => 'd:' + id, async (ctx, id) => [], { key: 'slug' })`],
	['live.gate(pred, live.stream)', `live.gate(\n  (ctx) => !!ctx.user,\n  live.stream('t2', async () => [], { merge: 'set' })\n)`, `live.stream('t2', async () => [], { merge: 'set' })`],
	['live.scoped(pred, live.stream)', `live.scoped((ctx) => true, live.stream('t3', async () => []),)`, `live.stream('t3', async () => [])`],
	['pipe(live.stream, ...transforms)', `pipe(\n  live.stream((ctx) => 'n:' + ctx.user.id, async () => [], { merge: 'crud', key: 'id' }),\n  pipe.filter((ctx, item) => !item.dismissed),\n  pipe.sort('createdAt', 'desc'),\n  pipe.limit(20),\n)`, `live.stream((ctx) => 'n:' + ctx.user.id, async () => [], { merge: 'crud', key: 'id' })`],
	['live.breaker(opts, live.stream)', `live.breaker({ breaker: cb, fallback: [] }, live.stream('t5', async () => [], { timeout: 15000 }))`, `live.stream('t5', async () => [], { timeout: 15000 })`],
	['live.public(live.channel)', `live.public(live.channel('c1', { merge: 'latest' }))`, `live.channel('c1', { merge: 'latest' })`],
	['live.gate(pred, live.channel)', `live.gate(() => true, live.channel('c2'))`, `live.channel('c2')`],
	['live.scoped(pred, live.channel)', `live.scoped((ctx) => !!ctx.user, live.channel('c5'))`, `live.channel('c5')`],
	['pipe(live.channel, ...)', `pipe(live.channel('c3', { merge: 'latest' }), pipe.limit(5))`, `live.channel('c3', { merge: 'latest' })`],
	['live.breaker(opts, live.channel)', `live.breaker({ breaker: cb }, live.channel('c4'))`, `live.channel('c4')`],
	['live.public(live.derived)', `live.public(live.derived(['src'], async () => 1))`, `live.derived(['src'], async () => 1)`],
	['live.gate(pred, live.derived)', `live.gate((ctx) => !!ctx.user, live.derived(['src'], async () => 1))`, `live.derived(['src'], async () => 1)`],
	['live.scoped(pred, live.derived)', `live.scoped((ctx) => !!ctx.user, live.derived(['src'], async () => 1))`, `live.derived(['src'], async () => 1)`],
	['live.scoped(pred, dynamic live.derived)', `live.scoped((ctx, id) => !!ctx.user, live.derived((id) => ['src:' + id], async (ctx, id) => id))`, `live.derived((id) => ['src:' + id], async (ctx, id) => id)`],
	['pipe(live.derived, ...)', `pipe(live.derived(['src'], async () => []), pipe.limit(10))`, `live.derived(['src'], async () => [])`],
	['live.breaker(opts, live.derived)', `live.breaker({ breaker: cb }, live.derived(['src'], async () => 1))`, `live.derived(['src'], async () => 1)`],
	['live.public(live.flag)', `live.public(live.flag('f1', false))`, `live.flag('f1', false)`],
	['live.gate(pred, live.flag)', `live.gate((ctx) => !!ctx.user, live.flag('f3', false))`, `live.flag('f3', false)`],
	['live.scoped(pred, live.flag)', `live.scoped((ctx) => !!ctx.user, live.flag('f2', false))`, `live.flag('f2', false)`],
	['pipe(live.flag, ...)', `pipe(live.flag('f4', false), { transformInit: (v) => v })`, `live.flag('f4', false)`],
	['live.breaker(opts, live.flag)', `live.breaker({ breaker: cb }, live.flag('f5', false))`, `live.flag('f5', false)`],
	['live.public(live.aggregate)', `live.public(live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n1' }))`, `live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n1' })`],
	['live.gate(pred, live.aggregate)', `live.gate((ctx) => !!ctx.user, live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n3' }))`, `live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n3' })`],
	['live.scoped(pred, live.aggregate)', `live.scoped((ctx) => !!ctx.user, live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n2' }))`, `live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n2' })`],
	['pipe(live.aggregate, ...)', `pipe(live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n4' }), { transformInit: (v) => v })`, `live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n4' })`],
	['live.breaker(opts, live.aggregate)', `live.breaker({ breaker: cb }, live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n5' }))`, `live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'n5' })`],
	['live.public(live.gate(pred, live.stream))', `live.public(live.gate(() => true, live.stream('t4', async () => [])))`, `live.stream('t4', async () => [])`],
	['nested scoped(gate(pipe(breaker(live.stream))))', `live.scoped(() => true, live.gate(() => true, pipe(live.breaker({ breaker: cb }, live.stream('t6', async () => [], { merge: 'set', timeout: 12000 })), pipe.limit(5))))`, `live.stream('t6', async () => [], { merge: 'set', timeout: 12000 })`]
];

describe('codegen for wrapped streams', () => {
	beforeEach(() => {
		_fileCache.clear();
		_codeCache.clear();
		_warnedExports.clear();
	});
	afterEach(() => {
		if (testRoot && existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
		testRoot = null;
	});

	for (const [label, wrapped, plain] of cases) {
		it(`${label} generates what the unwrapped declaration generates`, () => {
			setup({
				'wrapped.js': header + `export const feed = ${wrapped};\n`,
				// Its own topic: a wrapped stream's topic counts toward the duplicate check.
				'plain.js': header + `export const feed = ${plain.replace(/'(t\d)'/, "'$1p'")};\n`
			});
			const plugin = createPlugin();
			const warns = captureWarns(() => {
				const client = (mod) => lineFor(code(plugin.load('\0live:' + mod, { ssr: false })), mod, 'feed');
				const wrappedClient = client('wrapped');
				expect(wrappedClient).toContain('__stream(');
				expect(wrappedClient).toBe(client('plain'));

				const ssr = (mod) => code(plugin.load('\0live:' + mod, { ssr: true })).split('\n').filter((l) => l.includes('feed')).map((l) => l.replaceAll(mod, 'M')).join('\n');
				expect(ssr('wrapped').replace(/"[^"]*M\.js"/g, '""')).toBe(ssr('plain').replace(/"[^"]*M\.js"/g, '""'));

				const registry = code(plugin.load('\0live:__registry', { ssr: true })).split('\n');
				const reg = (mod) => registry.filter((l) => l.includes(mod + '/feed') || l.includes(mod + '.js')).map((l) => l.replaceAll(mod, 'M')).sort();
				expect(reg('wrapped')).toEqual(reg('plain'));
			});
			expect(warns.filter((w) => w.includes('not wrapped in live()'))).toEqual([]);

			const dts = _generateTypeDeclarations(liveDir, 'src/live');
			const block = (mod) => {
				const start = dts.indexOf(`declare module "$live/${mod}"`);
				const end = dts.indexOf('\n}', start);
				return dts.slice(start, end).split('\n').filter((l) => /\bfeed\b/.test(l)).join('\n');
			};
			expect(block('wrapped')).toMatch(/StreamStore|Readable/);
			expect(block('wrapped')).toBe(block('plain'));
		});
	}

	it('keeps a typed loader type through the wrapper in the declarations', () => {
		setup({
			'typed.ts': header + `type Item = { id: string };\nexport const feed = live.public(live.stream('typed', async (ctx): Promise<Item[]> => []));\n`,
			'typedplain.ts': header + `type Item = { id: string };\nexport const feed = live.stream('typedp', async (ctx): Promise<Item[]> => []);\n`
		});
		const dts = _generateTypeDeclarations(liveDir, 'src/live');
		const line = (mod) => dts.slice(dts.indexOf(`declare module "$live/${mod}"`)).split('\n').find((l) => /\bfeed\b/.test(l));
		expect(line('typed')).toBe(line('typedplain'));
		expect(line('typed')).toContain('$Server.StreamValue<__Live["feed"]>');
	});


	it.each([
		['rateLimit', '{ points: 1, window: 1000 }', "live.stream('feed', async () => [])"],
		['validated', 'schema', "live.channel('feed')"],
		['idempotent', '{}', "live.derived(['source'], async () => [])"],
		['lock', "'key'", "pipe(live.gate(() => true, live.stream('feed', async () => [])))"]
	])('rejects inline %s around a completed stream before generating a stub', (name, config, stream) => {
		setup({ 'bad.js': header + 'export const feed = live.public(live.' + name + '(' + config + ', ' + stream + '));\n' });
		for (const generate of [
			() => createPlugin().load('\0live:bad', { ssr: false }),
			() => _generateTypeDeclarations(liveDir, 'src/live')
		]) {
			expect(generate).toThrow('[REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER]');
			expect(generate).toThrow('export feed in src/live/bad');
		}
	});

	it.each([
		"live.deprecate(live.rateLimit(limit, live.stream('f', async () => [])), { use: 'newer' })",
		"live.validated(schema, live.deprecate(live.channel('f')))",
		"live.idempotent({}, wrapped satisfies AnyStream)",
		"live.lock('read', base as AnyStream)",
		"live.binary(base)",
		"live.upload(live.gate(allow, wrapped))",
		"live.multiplayer({ actions: { read: wrapped } })"
	])('identifies the invalid target and its source file for %s', (expression) => {
		setup({ 'legacy.ts': header + [
			"type AnyStream = ReturnType<typeof live.stream>;",
			"const base = live.stream('alias', async () => []) as AnyStream;",
			"const wrapped = live.deprecate(base, { use: 'newer' });",
			"export const feed = " + expression + ";"
		].join('\n') });
		const plugin = createPlugin();
		for (const generate of [
			() => plugin.transform("import { feed } from '$live/legacy'; feed()", resolve(testRoot, 'src/main.js')),
			() => plugin.load('\0live:legacy', { ssr: false }),
			() => plugin.load('\0live:legacy', { ssr: true }),
			() => plugin.load('\0live:__registry', { ssr: true }),
			() => _generateTypeDeclarations(liveDir, 'src/live')
		]) {
			expect(generate).toThrow('[REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER]');
			expect(generate).toThrow('export feed in src/live/legacy');
		}
	});

	it('builds typed local aliases as stores and preserves callable loaders and uploads', async () => {
		const source = header + [
			"import type { UploadContext } from 'svelte-realtime/server';",
			"type AnyStream = ReturnType<typeof live.stream>;",
			"const base = live.stream('alias', async () => [], { merge: 'set', timeout: 9000 }) as AnyStream;",
			"const gated = live.gate(() => true, base satisfies AnyStream);",
			"const read = live.stream('other', async () => []).load;",
			"const save = live.upload<(ctx: UploadContext, id: string) => Promise<string>>(async (ctx, id) => id, { timeout: 1111 });",
			"export const avatar = live.lock('a', save);",
			"export const feed = live.breaker({ breaker: cb }, gated);",
			"export const legacy = live.deprecate(live.stream('old', async () => [], { merge: 'latest' }), { use: 'feed' });",
			"export const readOld = live.deprecate(async (ctx, id: number) => id, { use: 'onDemand' });",
			"export const timed = live.deprecate(live(async () => 1, { timeout: 9000 }));",
			"export const limited = live.deprecate(live.rateLimit({ points: 1, window: 1000 }, async () => 1));",
			"export const inline = live.public((live.stream('more', async () => []) as AnyStream));",
			"export const paged = pipe(live.stream((ctx, key) => 'p:' + key, async () => []) satisfies AnyStream, pipe.limit(1));",
			"export const onDemand = live.lock('read', read);"
		].join('\n');
		setup({ 'aliases.ts': source });
		const { text } = _liveSource(source);
		expect(_extractStreamOptions(text, 'feed')).toMatchObject({ merge: 'set' });
		expect(_extractFunctionTimeout(text, 'feed')).toBe(9000);
		expect(_extractStreamOptions(text, 'legacy')).toMatchObject({ merge: 'latest' });
		const plugin = createPlugin();
		const warnings = captureWarns(() => {
			const client = code(plugin.load('\0live:aliases', { ssr: false }));
			const ssr = code(plugin.load('\0live:aliases', { ssr: true }));
			const registry = code(plugin.load('\0live:__registry', { ssr: true }));
			const types = _generateTypeDeclarations(liveDir, 'src/live');
			expect(ssr).toMatch(/export \* from ".*\/aliases\.ts"/);
			expect(client).toContain('export const timed = __rpc("aliases/timed", {"timeout":9000})');
			for (const name of ['readOld', 'timed', 'limited']) {
				expect(client).toContain(`export const ${name} = __rpc("aliases/${name}"`);
				expect(registry).toContain(`__register("aliases/${name}"`);
				expectRpcType(types, name);
			}
		});
		expect(warnings.filter(w => w.includes('not wrapped in live()'))).toEqual([]);
		const entry = resolve(testRoot, 'src/main.js');
		writeFileSync(entry, "export { feed, legacy, inline, paged, onDemand, readOld, timed, limited, avatar } from '$live/aliases';");
		const output = await build({
			root: testRoot, configFile: false, logLevel: 'silent',
			resolve: { alias: { 'svelte-realtime/client': resolve(import.meta.dirname, '../src/client.js') } },
			plugins: [svelteRealtime({ devtools: false })],
			build: { write: false, lib: { entry, formats: ['es'], fileName: 'main' } }
		});
		const chunk = [output].flat().flatMap(result => result.output).find(item => item.isEntry);
		const client = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
		for (const store of [client.feed, client.legacy, client.inline, client.paged('one')]) {
			expect(store.subscribe).toBeTypeOf('function');
		}
		expect(client.onDemand).toBeTypeOf('function');
		for (const rpc of [client.readOld, client.timed, client.limited]) expect(rpc).toBeTypeOf('function');
		const handle = client.avatar(new Uint8Array([1]), 'photo');
		expect(handle.total).toBe(1);
		handle.cancel();
	});

	const deprecated = handler => `live.deprecate(${handler}, { use: 'next', message: 'a, (b)' })`;
	const handler = 'async (ctx, id) => id';
	it.each([
		['a live handler', mark => mark(`live(${handler}, { timeout: 9000 })`)],
		['live.validated', mark => mark(`live.validated(schema, ${handler})`)],
		['live.rateLimit', mark => mark(`live.rateLimit({ points: 1, window: 1000 }, ${handler})`)],
		['live.idempotent', mark => mark(`live.idempotent({ ttl: 5 }, ${handler})`)],
		['live.lock', mark => mark(`live.lock('key', ${handler})`)],
		['live.breaker', mark => mark(`live.breaker({ breaker }, ${handler})`)],
		['live.scoped', mark => mark(`live.scoped(() => true, ${handler})`)],
		['live.public', mark => mark(`live.public(${handler})`)],
		['live.volatile', mark => mark(`live.volatile(${handler})`)],
		['live.binary', mark => mark('live.binary(async (ctx, bytes, name) => name, { maxSize: 10 })')],
		['live.upload', mark => mark('live.upload(async (ctx, name) => name)')],
		['a public binary handler', mark => mark('live.public(live.binary(async (ctx, bytes, name) => name, { maxSize: 10 }))')],
		['a public upload handler', mark => mark('live.public(live.upload(async (ctx, name) => name))')],
		['a stream', mark => mark("live.stream('feed', async () => [], { merge: 'latest' })")],
		['a stream factory', mark => mark("live.stream((ctx, id) => 'feed:' + id, async () => [])")],
		['a channel', mark => mark("live.channel((ctx, id) => 'feed:' + id)")],
		['a derived stream', mark => mark("live.derived(['feed'], async () => 1)")],
		['a piped stream', mark => mark("pipe(live.stream('feed', async () => []), pipe.limit(1))")],
		['a handler inside a rate limit', mark => `live.rateLimit({ points: 1, window: 1000 }, ${mark(`live(${handler})`)})`],
		['a handler inside a guard chain', mark => `live.scoped(() => true, live.validated(schema, ${mark(`live(${handler})`)}))`],
		['a public handler', mark => `live.public(${mark(handler)})`],
		['a scoped handler', mark => `live.scoped(() => true, ${mark(handler)})`],
		['a volatile handler', mark => `live.volatile(${mark(handler)})`],
		['a stream inside a guard chain', mark => `live.scoped(() => true, live.gate(() => true, ${mark("live.stream('feed', async () => [])")}))`],
		['a public stream', mark => `live.public(${mark("live.stream('feed', async () => [])")})`]
	])('generates the same client, SSR, registry and type code for %s marked deprecated', (_name, write) => {
		const generate = (mark) => {
			setup({ 'old.ts': header + 'export const old = ' + write(mark) + ';\n' });
			const plugin = createPlugin();
			let generated;
			const warnings = captureWarns(() => {
				generated = [
					code(plugin.load('\0live:old', { ssr: false })), code(plugin.load('\0live:old', { ssr: true })),
					code(plugin.load('\0live:__registry', { ssr: true })),
					_generateTypeDeclarations(liveDir, 'src/live')
				].join('\n').replaceAll(testRoot.replaceAll('\\', '/'), '');
			});
			rmSync(testRoot, { recursive: true, force: true });
			return { generated, warnings };
		};
		const marked = generate(deprecated);
		expect(marked).toEqual(generate(inner => inner));
		expect(marked.generated).toContain('export const old');
	});

	it('generates binary and upload transport stubs for live.public() wrappers without missing-guard warnings', () => {
		setup({
			'files.ts': [
				"import { live } from 'svelte-realtime/server';",
				"export const bin = live.public(live.binary(async (ctx, bytes: Uint8Array) => bytes.length, { maxSize: 1024 }));",
				"export const up = live.public(live.upload(async (ctx, name: string) => name));"
			].join('\n') + '\n'
		});
		const plugin = createPlugin();
		let client;
		let registry;
		const warnings = captureWarns(() => {
			client = code(plugin.load('\0live:files', { ssr: false }));
			registry = code(plugin.load('\0live:__registry', { ssr: true }));
		});
		expect(client).toContain('export const bin = __binaryRpc("files/bin"');
		expect(client).toContain('export const up = __upload("files/up"');
		expect(registry).toContain('__register("files/bin"');
		expect(registry).toContain('__register("files/up"');
		expect(warnings).toEqual([]);
	});

	it.each([
		['a deprecated schedule', "export const tick = live.deprecate(live.cron('* * * * *', 'tick', async () => 1));"],
		['a double-deprecated schedule', "export const tick = live.deprecate(live.deprecate(live.cron('* * * * *', 'tick', async () => 1)));"],
		['a public-wrapped deprecated schedule', "export const tick = live.deprecate(live.public(live.cron('* * * * *', 'tick', async () => 1)));"],
		['a commented deprecated schedule', "export const tick = live.deprecate(/* old */ live.cron('* * * * *', 'tick', async () => 1));"],
		['a parenthesized deprecated schedule', "export const tick = live.deprecate((live.cron('* * * * *', 'tick', async () => 1)));"],
		['an aliased deprecated schedule', "const job = live.cron('* * * * *', 'tick', async () => 1);\nexport const tick = live.deprecate(job);"],
		['a spaced member deprecated schedule', "export const tick = live.deprecate(live . cron('* * * * *', 'tick', async () => 1));"],
		['a deprecated room namespace', "export const tick = live.deprecate(live.deprecate(live.room({ topic: () => 'r', init: async () => [] })));"],
		['a deprecated document namespace', "export const tick = live.deprecate(live.public(live.doc({ topic: () => 'd' })));"],
		['a deprecated inbound webhook', "export const tick = live.deprecate(/* old */ live.webhooks.inbound({ verify: () => true }, async () => {}));"]
	])('does not offer %s to clients', (_label, decl) => {
		setup({ 'old.ts': header + decl + '\n' });
		const plugin = createPlugin();
		const warnings = captureWarns(() => {
			expect(code(plugin.load('\0live:old', { ssr: false }))).not.toContain('tick');
			// The server runs the job, as it runs one that is not deprecated.
			const registry = code(plugin.load('\0live:__registry', { ssr: true }));
			if (decl.includes('cron')) expect(registry).toContain('__registerCron("old/tick"');
			else expect(registry).not.toContain('old/tick');
		});
		if (decl.includes('cron')) return expect(warnings).toEqual([]);
		expect(warnings.join()).toContain("exports 'tick' which is not wrapped in live()");
	});

	it('does not let a public-wrapped deprecated webhook suppress missing-guard warnings', () => {
		setup({
			'mixed.ts': [
				"import { live } from 'svelte-realtime/server';",
				"export const ping = live(async () => 'pong');",
				"export const hook = live.deprecate(live.public(live.webhooks.inbound({ verify: () => true }, async () => {})));"
			].join('\n') + '\n'
		});
		const plugin = createPlugin();
		const warnings = captureWarns(() => {
			const client = code(plugin.load('\0live:mixed', { ssr: false }));
			expect(client).toContain('export const ping = __rpc("mixed/ping")');
			expect(client).not.toContain('hook');
		});
		expect(warnings.some(w => w.includes('no _guard'))).toBe(true);
	});

	it.each([
		['a plain factory call', 'export const old = live.deprecate(makeStream(async () => []));'],
		['a non-live lock method', 'export const old = live.deprecate(factory.lock(dynStream));'],
		['a non-live public method', 'export const old = live.deprecate(factory.public(async () => []));'],
		['a non-live stream method', "export const old = live.deprecate(factory.stream('t', async () => []));"]
	])('loads a deprecated module at startup when the target is %s', (_label, decl) => {
		setup({ 'factory.ts': header + decl + '\n' });
		const plugin = createPlugin();
		const registry = code(plugin.load('\0live:__registry', { ssr: true }));
		expect(registry).toMatch(/__registerStreamPolicy\(\(\) => import\("[^"]+\/factory\.ts"\), true, "src\/live\/factory\.ts"\);/);
		expect(registry).not.toContain('import * as');
	});

	it.each([
		['live.binary()', "live.binary(live.stream('feed', async () => []), { maxSize: 1024 })"],
		['live.upload()', "live.public(live.upload(pipe(live.channel('feed'))))"],
		['live.stream() loader', "live.stream('feed', live.binary(async () => []))"],
		['live.derived() loader', "live.derived(['source'], live.upload(async () => []))"],
		['live.room() action', "live.room({ topic: () => 'room', topicArgs: 0, init: async () => [], actions: { save: (live.derived(['source'], async () => []) as any) } })"],
		['live.multiplayer() action', "live.multiplayer({ topic: () => 'room', topicArgs: 0, actions: { save: live.gate(() => true, live.channel('feed')) } })"]
	])('refuses inline %s targets for client, SSR, and declaration codegen', (name, expression) => {
		setup({ 'bad.ts': header + 'export const feed = ' + expression + ';\n' });
		const error = '[REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER]';
		const plugin = createPlugin();
		for (const ssr of [false, true]) {
			const load = () => plugin.load('\0live:bad', { ssr });
			expect(load).toThrow(error);
			expect(load).toThrow(name);
			expect(load).toThrow('in src/live/bad');
		}
		expect(() => _generateTypeDeclarations(liveDir, 'src/live')).toThrow(error);
	});

	it('keeps typed callbacks and does not treat callback bodies or properties as completed handlers', () => {
		const input = header + [
			"type Named<T, U> = { name: T; size: U };",
			"export const binary = live.binary(async (ctx: unknown, bytes: ArrayBuffer): Promise<Named<string, number>> => ({name: 'payload', size: bytes.byteLength}));",
			"export const upload = live.upload(async (ctx: unknown, label: string) => label);",
			"export const room = live.room({ topic: () => 'room', topicArgs: 0, init: async () => [], actions: {",
			"  save: async (ctx: unknown, title: string) => live.stream('nested', async () => title).load,",
			"  get: live.stream('property', async () => []).load",
			"} });"
		].join('\n');
		setup({ 'typed-handlers.ts': input });
		const plugin = createPlugin();
		const out = code(plugin.load('\0live:typed-handlers', { ssr: false }));
		expect(out).toContain('export const binary = __binaryRpc("typed-handlers/binary")');
		expect(out).toContain('export const upload = __upload("typed-handlers/upload")');
		expect(out).toContain('save: __rpc("typed-handlers/room/__action/save")');
		expect(out).toContain('get: __rpc("typed-handlers/room/__action/get")');
		expect(code(plugin.load('\0live:typed-handlers', { ssr: true }))).toContain('export { _room as room }');
		const declarations = _generateTypeDeclarations(liveDir, 'src/live');
		expect(declarations).toContain('export const binary:');
		expect(declarations).toContain('export const upload:');
		expect(declarations).toContain('export const room:');
	});

	it('emits a stream stub when an RPC wrapper protects its loader', () => {
		setup({
			'feeds.js': header +
				"export const feed = live.gate(() => true, live.stream('feed', live.rateLimit({ points: 1, window: 1000 }, async () => [])));\n" +
				"export const onDemand = live.lock('read', live.stream('other', async () => []).load);\n"
		});
		const out = code(createPlugin().load('\0live:feeds', { ssr: false }));
		expect(out).toContain('export const feed = __stream("feeds/feed", {"merge":"crud","key":"id"})');
		expect(out).toContain('export const onDemand = __rpc("feeds/onDemand")');
	});

	it('a live.public RPC stays an RPC', () => {
		setup({ 'rpc.js': `import { live } from 'svelte-realtime/server';\nexport const now = live.public(() => Date.now());\nexport const later = live.public(live.rateLimit({ points: 1, window: 1000 }, async () => 1));\n` });
		const out = code(createPlugin().load('\0live:rpc', { ssr: false }));
		expect(out).toContain('export const now = __rpc("rpc/now")');
		expect(out).toContain('export const later = __rpc("rpc/later")');
	});

	it('live.public around a stream (including inside pipe) still counts as the module public marker', () => {
		setup({
			'open.js': `import { live } from 'svelte-realtime/server';\nexport const feed = live.public(live.stream('open', async () => []));\nexport const send = live(async () => {});\n`,
			'piped.js': `import { live, pipe } from 'svelte-realtime/server';\nexport const feed = pipe(live.public(live.stream('open2', async () => [])), pipe.limit(5));\nexport const send = live(async () => {});\n`
		});
		const plugin = createPlugin();
		const warns = captureWarns(() => {
			plugin.load('\0live:open', { ssr: false });
			plugin.load('\0live:piped', { ssr: false });
		});
		expect(warns.filter((w) => w.includes('_guard'))).toEqual([]);
	});

	for (const [label, wrapExpr] of [
		['live.public', (inner) => `live.public(${inner})`],
		['live.scoped', (inner) => `live.scoped((ctx) => !!ctx.user, ${inner})`],
		['live.gate', (inner) => `live.gate((ctx) => !!ctx.user, ${inner})`],
		['pipe', (inner) => `pipe(${inner}, { transformInit: (v) => v })`],
		['live.breaker', (inner) => `live.breaker({ breaker: cb }, ${inner})`]
	]) {
		it(`${label} around a windowed live.aggregate generates what the unwrapped declaration generates`, () => {
			const winDecl = `live.aggregate('orders', { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'wagg', windows: { all: { type: 'lifetime' } } })`;
			setup({
				'wrapped.js': header + `export const feed = ${wrapExpr(winDecl)};\n`,
				'plain.js': header + `export const feed = ${winDecl.replace("'wagg'", "'waggp'")};\n`
			});
			const plugin = createPlugin();
			const norm = (s, mod) => s.replaceAll(mod + '/', 'M/').replaceAll('/' + mod + '"', '/M"').replaceAll(mod + '.js', 'M.js').replaceAll('"' + mod + '"', '"M"').replace(/"[^"]*M\.js"/g, '""');
			expect(norm(code(plugin.load('\0live:wrapped', { ssr: false })), 'wrapped')).toBe(norm(code(plugin.load('\0live:plain', { ssr: false })), 'plain'));
			expect(norm(code(plugin.load('\0live:wrapped', { ssr: true })), 'wrapped')).toBe(norm(code(plugin.load('\0live:plain', { ssr: true })), 'plain'));
			const registry = code(plugin.load('\0live:__registry', { ssr: true })).split('\n');
			const reg = (mod) => registry.filter((l) => l.includes(mod + '/feed') || l.includes(mod + '.js')).map((l) => norm(l, mod)).sort();
			expect(reg('wrapped')).toEqual(reg('plain'));
			const dts = _generateTypeDeclarations(liveDir, 'src/live');
			const block = (mod) => {
				const start = dts.indexOf(`declare module "$live/${mod}"`);
				const end = dts.indexOf('\n}', start);
				return dts.slice(start, end).split('\n').filter((l) => /\bfeed\b/.test(l)).join('\n');
			};
			expect(block('wrapped')).toBe(block('plain'));
		});
	}

	it('live.breaker and live.scoped around plain live() RPCs emit RPC stubs, extract timeout, and preserve TS signatures', () => {
		setup({
			'rpcs.ts': header +
				`export const guarded = live.scoped((ctx) => !!ctx.user, live(async (ctx, orgId: string): Promise<number> => 1, { timeout: 9000 }));\n` +
				`export const validated = live.scoped((ctx) => !!ctx.user, live.validated(schema, async (ctx, orgId: string, patch: { name: string }): Promise<boolean> => true));\n` +
				`export const protectedOp = live.breaker({ breaker: cb }, live(async (ctx, x: string): Promise<number> => 2, { timeout: 11000 }));\n`
		});
		const plugin = createPlugin();
		const out = code(plugin.load('\0live:rpcs', { ssr: false }));
		expect(out).toContain('export const guarded = __rpc("rpcs/guarded", {"timeout":9000})');
		expect(out).toContain('export const validated = __rpc("rpcs/validated")');
		expect(out).toContain('export const protectedOp = __rpc("rpcs/protectedOp", {"timeout":11000})');
		const reg = code(plugin.load('\0live:__registry', { ssr: true }));
		expect(reg).toContain('__register("rpcs/guarded"');
		expect(reg).toContain('__register("rpcs/validated"');
		expect(reg).toContain('__register("rpcs/protectedOp"');
		const dts = _generateTypeDeclarations(liveDir, 'src/live');
		for (const name of ['guarded', 'validated', 'protectedOp']) expectRpcType(dts, name);
	});

	it('handles arbitrary whitespace and newlines between wrapper name and opening paren', () => {
		setup({
			'spaced.js': header +
				`export const feed = live.breaker               ({ breaker: cb }, live.stream               ('spaced', async () => []));\n` +
				`export const other = live.scoped\n                ((ctx) => !!ctx.user, live.flag\n                ('spaced-flag', false));\n`
		});
		const out = code(createPlugin().load('\0live:spaced', { ssr: false }));
		expect(out).toContain('export const feed = __stream("spaced/feed"');
		expect(out).toContain('export const other = __stream("spaced/other"');
		expect(out).not.toContain('__rpc("spaced/');
	});

	it('does not touch a pipe() call that does not wrap a live stream', () => {
		setup({
			'helper.js': header +
				`const helper = pipe(otherFn, x => x);\n` +
				`export const feed = live.stream('plain-t', async () => []);\n`
		});
		const out = code(createPlugin().load('\0live:helper', { ssr: false }));
		expect(out).toContain('export const feed = __stream("helper/feed"');
		expect(out).not.toContain('helper/helper');
	});

	it('ignores wrapped declarations inside comments and strings', () => {
		setup({
			'notes.js': header +
				`// export const old = live.gate(() => true, live.derived(['src'], async () => 1));
` +
				`/* export const older = live.public(live.stream('x', async () => [])); */
` +
				`const doc = "export const quoted = live.scoped(() => true, live.flag('q', 1));";
` +
				`export const feed = live.public(live.stream('notes', async () => []));
`
		});
		const out = code(createPlugin().load('\0live:notes', { ssr: false }));
		expect(out).toContain('export const feed = __stream(');
		// None of them is generated (and the commented gate-around-derived does
		// not fail the build).
		expect(out).not.toMatch(/export const (old|older|quoted)/);
	});

	it('finds a wrapped export after nested templates and an unterminated quote', () => {
		setup({
			'tricky.js': header +
				"const label = `a ${ \"}\" + `b ${'}'} c` } d`;\n" +
				"const odd = `x ${ { y: `z` }.y }`;\n" +
				"const broken = 'it\n" +
				"export const feed = live.public(live.stream('tricky', async () => []));\n"
		});
		const out = code(createPlugin().load('\0live:tricky', { ssr: false }));
		expect(out).toContain('export const feed = __stream("tricky/feed"');
	});

	for (const [label, eol, quote] of [['CRLF', '\r\n', "'"], ['LF', '\n', "'"], ['CRLF', '\r\n', '"'], ['LF', '\n', '"']]) {
		it(`reads a ${quote}-quoted string continued over a ${label} line break as one string`, () => {
			// If the continuation ended the string, its second line would be
			// read as code, and its backtick would open a template that hides
			// the export below it.
			setup({
				'continued.js': header +
					`const text = ${quote}a\\${eol}b \`${quote};${eol}` +
					`export const feed = live.public(live.stream('continued', async () => []));${eol}`
			});
			const out = code(createPlugin().load('\0live:continued', { ssr: false }));
			expect(out).toContain('export const feed = __stream("continued/feed"');
		});
	}

	const uploadPlain = `live.upload(async (ctx, name) => name, { timeout: 15000 })`;
	const uploadVolatileHandler = `live.upload(live.volatile(async (ctx, name) => name), { timeout: 15000 })`;
	it.each([
		['live.upload(live.volatile)', uploadVolatileHandler],
		['live.public(live.upload(live.volatile))', `live.public(${uploadVolatileHandler})`],
		['live.public(live.upload)', `live.public(${uploadPlain})`],
		['live.rateLimit(cfg, live.upload)', `live.rateLimit({ points: 5, window: 60000 }, ${uploadPlain})`],
		['live.scoped(pred, live.upload)', `live.scoped((ctx) => !!ctx.user, ${uploadPlain})`],
		['live.lock(key, live.upload)', `live.lock((ctx, name) => name, ${uploadPlain})`],
		['live.idempotent(cfg, live.upload)', `live.idempotent({ keyFrom: (_ctx, name) => name }, ${uploadPlain})`],
		['live.deprecate(live.upload)', `live.deprecate(${uploadPlain}, { use: 'v2' })`],
		['live.validated(schema, live.upload)', `live.validated(schema, ${uploadPlain})`],
		['live.breaker(cfg, live.upload)', `live.breaker({ breaker }, ${uploadPlain})`],
		['live(live.upload)', `live(${uploadPlain})`],
		['nested wrappers around live.upload', `live.public(live.scoped((ctx) => !!ctx.user, live.rateLimit({ points: 5, window: 60000 }, live.validated(schema, live.breaker({ breaker }, live.lock('up', live.idempotent({}, ${uploadPlain})))))))`]
	])('%s generates the same upload stub, registry entry, and types as plain live.upload()', (_label, wrapped) => {
		setup({
			'wrapped.ts': header + `export const avatar = ${wrapped};\n`,
			'plain.ts': header + `export const avatar = ${uploadPlain};\n`
		});
		const plugin = createPlugin();
		const warns = captureWarns(() => {
			const client = (mod) => lineFor(code(plugin.load('\0live:' + mod, { ssr: false })), mod, 'avatar');
			const wrappedClient = client('wrapped');
			expect(wrappedClient).toContain('__upload(');
			expect(wrappedClient).toContain('{"timeout":15000}');
			expect(wrappedClient).not.toContain('__rpc(');
			expect(wrappedClient).toBe(client('plain'));

			const registry = code(plugin.load('\0live:__registry', { ssr: true })).split('\n');
			const reg = (mod) => registry.filter((l) => l.includes(mod + '/avatar') || l.includes(mod + '.ts')).map((l) => l.replaceAll(mod, 'M')).sort();
			expect(reg('wrapped')).toEqual(reg('plain'));
		});
		expect(warns.filter((w) => w.includes('not wrapped in live()'))).toEqual([]);

		const dts = _generateTypeDeclarations(liveDir, 'src/live');
		const line = (mod) => dts.slice(dts.indexOf(`declare module "$live/${mod}"`)).split('\n').find((l) => /\bavatar\b/.test(l));
		expect(line('wrapped')).toContain('$Client.UploadHandle<');
		expect(line('wrapped')).toBe(line('plain'));
	});

	it.each([
		'live.upload<(ctx: UploadContext, id: string) => Promise<string>>',
		'live . upload',
		'(live.upload)',
		'(live).upload',
		'live. /* files */ upload'
	])('keeps direct and wrapped calls to %s as uploads', (callee) => {
		setup({ 'files.ts': header + [
			"import type { UploadContext } from 'svelte-realtime/server';",
			`export const avatar = live.lock('a', ${callee}(async (ctx, id) => id, { timeout: 1111 }));`,
			`export const photo = ${callee}(async (ctx, id) => id, { timeout: 2222 });`,
			`export const save = live(async () => ${callee}(async (ctx, id) => id));`
		].join('\n') });
		const plugin = createPlugin();
		const warnings = captureWarns(() => {
			const client = code(plugin.load('\0live:files', { ssr: false }));
			const registry = code(plugin.load('\0live:__registry', { ssr: true }));
			const types = _generateTypeDeclarations(liveDir, 'src/live');
			for (const [name, timeout] of [['avatar', 1111], ['photo', 2222]]) {
				expect(client).toContain(`export const ${name} = __upload("files/${name}", {"timeout":${timeout}})`);
				expect(registry).toContain(`__register("files/${name}"`);
				expect(types).toContain(`$Client.UploadHandle<$Server.LiveResult<__Live["${name}"]>>`);
			}
			expect(client).toContain('export const save = __rpc("files/save")');
			expectRpcType(types, 'save');
		});
		expect(warnings).toEqual([]);
	});

	it('unwraps wrapped uploads in the fallback scanner and suppresses no-_guard warnings for live.public()', () => {
		setup({
			'fallback.js': [
				"import { live } from 'svelte-realtime/server';",
				"const broken = 'unterminated",
				"export const limited = live.public(live.rateLimit({ points: 5, window: 60000 }, live.upload(async (ctx) => 1)));",
				"export const scoped = live.scoped(() => true, live.validated(schema, live.breaker({ breaker }, live.lock('k', live.idempotent({}, live.upload(async (ctx) => 2))))));"
			].join('\n')
		});
		const plugin = createPlugin();
		const warns = captureWarns(() => {
			const out = code(plugin.load('\0live:fallback', { ssr: false }));
			expect(out).toContain('export const limited = __upload("fallback/limited"');
			expect(out).toContain('export const scoped = __upload("fallback/scoped"');
		});
		expect(warns.filter((w) => w.includes('no _guard'))).toEqual([]);
	});

	it.each([
		['live.volatile(live.upload(...))', 'live.volatile(live.upload(async (ctx) => 1))'],
		['live.public(live.volatile(live.upload(...)))', 'live.public(live.volatile(live.upload(async (ctx) => 1)))'],
		['live.volatile(live.lock(key, upload))', "live.volatile(live.lock('a', (live.upload)(async (ctx) => 1)))"],
		['live.gate(pred, live.upload(...))', 'live.gate(() => true, live.upload(async (ctx) => 1))'],
		['live.validated(schema, pipe(live.upload(...)))', 'live.validated(schema, pipe(live.upload(async (ctx) => 1)))'],
		['live.binary(live.upload(...))', 'live.binary(live.upload(async (ctx) => 1))'],
		['live.breaker(cfg, live.binary(live.lock(key, upload)))', "live.breaker({ breaker }, live.binary(live.lock('a', live.upload(async (ctx) => 1))))"]
	])('rejects %s during codegen and type generation', (_label, expr) => {
		setup({ 'bad.js': header + `export const up = ${expr};\n` });
		const plugin = createPlugin();
		for (const run of [
			() => plugin.load('\0live:bad', { ssr: false }),
			() => plugin.load('\0live:bad', { ssr: true }),
			() => plugin.load('\0live:__registry', { ssr: true }),
			() => _generateTypeDeclarations(liveDir, 'src/live')
		]) {
			expect(run).toThrow(/(volatile|gate|pipe|binary)\(\) cannot wrap live\.upload\(\)/);
		}
	});
});
