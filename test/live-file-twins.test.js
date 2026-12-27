// Two files in src/live that have one name, such as admin.js beside admin.ts.
// A `_guard` belongs to the name, so only one file may have it.

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { build, createServer } from 'vite';
import realtime from '../src/vite.js';
import { generateTypes } from '../src/vite/generate-types.js';
import { createTestEnv } from '../src/testing.js';
import { guard, live } from '../src/server.js';

const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
const imports = "import { guard, live } from 'svelte-realtime/server';\n";
const guarded = imports + 'export const _guard = guard({ authenticated: true });\nexport const list = live(() => "secret");\n';
const unguarded = imports + 'export const other = live(() => "other");\n';

let root;
afterEach(() => {
	vi.restoreAllMocks();
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

/** @param {Record<string, string>} files below src/live */
function app(files) {
	root = mkdtempSync(join(process.cwd(), '.twins-'));
	const put = (file, source) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), source); };
	put('src/hooks.ws.js', "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\n");
	put('entry.js', "export { createTestEnv } from 'svelte-realtime/testing';\n");
	for (const [file, source] of Object.entries(files)) put('src/live/' + file, source);
}

const buildApp = () => build({
	root, configFile: false, logLevel: 'silent',
	plugins: [realtime({ typedImports: false, devtools: false })],
	build: { ssr: true, rollupOptions: { input: { index: join(root, 'entry.js') } } }
});

const serveApp = async (typedImports = false, watch = undefined) => {
	const server = await createServer({
		root, configFile: false, logLevel: 'silent', cacheDir: join(root, '.vite'),
		server: { host: '127.0.0.1', port: 0, watch },
		optimizeDeps: { noDiscovery: true },
		resolve: { alias: {
			'svelte-realtime/server': join(process.cwd(), 'src/server.js'),
			'svelte-realtime/testing': join(process.cwd(), 'src/testing.js')
		} },
		plugins: [realtime({ typedImports, devtools: false })]
	});
	try { await server.listen(); } catch (error) { await server.close(); throw error; }
	return server;
};

/** What a visitor without a session gets for each path. */
async function visitor(runtime, ...paths) {
	const env = runtime.createTestEnv();
	try {
		const client = env.connect({});
		return await Promise.all(paths.map(path => client.call(path).then(value => value, error => error.code)));
	} finally {
		env.cleanup();
	}
}

const message = (error) => String(error?.message ?? error);
/** @param {string} text @param {string[]} files */
const namesBoth = (text, files) => {
	expect(text).toContain('Two files for one live module');
	for (const file of files) expect(text).toContain(join('src/live', file));
};

const twins = [
	['the guard in the .js file', { 'admin.js': guarded, 'admin.ts': unguarded }],
	['the guard in the .ts file', { 'admin.js': unguarded, 'admin.ts': guarded }],
	['a guard in both', { 'admin.js': guarded, 'admin.ts': guarded }],
	['no guard and the same function', { 'admin.js': unguarded, 'admin.ts': unguarded }],
	['a file that only passes the other one on', { 'admin.js': "export * from './admin.ts';\n", 'admin.ts': guarded }],
	['a file with nothing to call', { 'admin.js': guarded, 'admin.ts': 'export type Row = { id: string };\n' }],
	['a nested folder', { 'staff/admin.js': guarded, 'staff/admin.ts': unguarded }],
	['two .svelte files', { 'admin.svelte.js': guarded, 'admin.svelte.ts': unguarded }],
	// Outside Windows a backslash can be part of a file name.
	...(sep === '/' ? [['a backslash for a folder', { 'staff\\admin.js': guarded, 'staff/admin.js': unguarded }]] : [])
];

describe('two files with one name', () => {
	it.each(twins)('stop the build, which names both: %s', async (_label, files) => {
		app(files);
		const error = await buildApp().then(() => null, error => error);
		namesBoth(message(error), Object.keys(files));
	});

	it.each(twins)('stop vite dev, which names both: %s', async (_label, files) => {
		app(files);
		const error = await serveApp().then(server => server.close(), error => error);
		namesBoth(message(error), Object.keys(files));
	});

	it('names every pair at once', async () => {
		app({ 'a.js': unguarded, 'a.ts': unguarded, 'b.js': unguarded, 'b.ts': unguarded });
		const error = await buildApp().then(() => null, error => error);
		namesBoth(message(error), ['a.js', 'a.ts', 'b.js', 'b.ts']);
	});

	it('stop the type generation without Vite', () => {
		app({ 'admin.js': guarded, 'admin.ts': unguarded });
		expect(() => generateTypes({ root })).toThrow('Two files for one live module');
		expect(existsSync(join(root, 'src/live/$types.d.ts'))).toBe(false);
	});
});

describe.each([true, false])('a second file that appears while vite dev runs (typedImports: %s)', (typedImports) => {
	it.each([
		['admin.js', 'admin.ts'],
		['admin.ts', 'admin.js']
	])('%s keeps its guard beside %s, and the fix is picked up', async (first, second) => {
		app({ [first]: guarded, 'chat.js': imports + 'export const send = live(() => "before");\n' });
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const server = await serveApp(typedImports);
		try {
			await server.ssrLoadModule('/src/hooks.ws.js');
			const runtime = await server.ssrLoadModule('/entry.js');
			expect(await visitor(runtime, 'admin/list', 'chat/send')).toEqual(['UNAUTHENTICATED', 'before']);
			await expect.poll(() => Object.values(server.watcher.getWatched()).flat(), { timeout: 10_000 }).toContain(first);

			writeFileSync(join(root, 'src/live', second), unguarded);
			await expect.poll(() => logged.mock.calls.flat().map(message).join('\n'), { timeout: 10_000 }).toContain('Two files for one live module');
			namesBoth(logged.mock.calls.flat().map(message).join('\n'), [first, second]);
			const during = await visitor(runtime, 'admin/list', 'admin/other');
			expect(during[0]).toBe('UNAUTHENTICATED');
			expect(during[1]).not.toBe('other');

			// The move is finished: the old file goes, the new one has the guard.
			writeFileSync(join(root, 'src/live', second), guarded.replace('"secret"', '"moved"'));
			unlinkSync(join(root, 'src/live', first));
			await expect.poll(async () => {
				const env = runtime.createTestEnv();
				try { return await env.connect({ id: 'a' }).call('admin/list'); } finally { env.cleanup(); }
			}, { timeout: 10_000 }).toBe('moved');
			expect(await visitor(runtime, 'admin/list')).toEqual(['UNAUTHENTICATED']);
		} finally {
			await server.close();
		}
	}, 45_000);
});

it('a reload of the hooks in vite dev fails while two files share a name', async () => {
	app({ 'admin.js': guarded });
	const server = await serveApp(false, null);
	try {
		await server.ssrLoadModule('/src/hooks.ws.js');
		writeFileSync(join(root, 'src/live/admin.ts'), unguarded);
		server.moduleGraph.invalidateAll();
		const error = await server.ssrLoadModule('/src/hooks.ws.js').then(() => null, error => error);
		namesBoth(message(error), ['admin.js', 'admin.ts']);
	} finally {
		await server.close();
	}
}, 30_000);

it('files that only look alike build, and each guard holds for its own file', async () => {
	app({
		'admin.js': guarded,
		'admin.d.ts': 'export const list: unknown;\n',
		'admin.shared.ts': 'export const size = 3;\n',
		'admin.test.ts': 'export {};\n',
		'admin.mjs': 'export const helper = 1;\n',
		// A name of its own on every system, in the registry and for its guard.
		'Admin.ts': unguarded,
		'admin/index.js': unguarded,
		'admin/users.ts': unguarded,
		'staff/admin.ts': unguarded
	});
	await buildApp();
	const runtime = await nativeImport(pathToFileURL(join(root, 'dist/index.js')).href);
	await nativeImport(pathToFileURL(join(root, 'dist/__live-registry.js')).href);
	expect(await visitor(runtime, 'admin/list', 'Admin/other', 'admin/index/other', 'admin/users/other', 'staff/admin/other'))
		.toEqual(['UNAUTHENTICATED', 'other', 'other', 'other', 'other']);
}, 30_000);

describe('one function exported by two live files', () => {
	it.each([
		['public', 'pub/a'],
		['public', 'adm/a'],
		['deprecate', 'pub/a'],
		['deprecate', 'adm/a']
	])('%s keeps each file guard when %s loads first', async (wrapper, first) => {
		const exportLine = 'live.public(shared)';
		const shared = wrapper === 'public'
			? "live.public(live(() => 'row'))"
			: "live.deprecate(live.public(live(() => 'row')), { since: '0.6' })";
		const imported = "import { live, guard } from 'svelte-realtime/server';\nimport { shared } from '../shared.js';\n";
		app({
			'pub.js': imported + `export const a = ${exportLine};\n`,
			'adm.js': imported + `export const _guard = guard({ authenticated: true });\nexport const a = ${exportLine};\n`
		});
		writeFileSync(join(root, 'src/shared.js'), `import { live } from 'svelte-realtime/server';\nexport const shared = ${shared};\n`);
		await buildApp();
		const runtime = await nativeImport(pathToFileURL(join(root, 'dist/index.js')).href);
		await nativeImport(pathToFileURL(join(root, 'dist/__live-registry.js')).href);
		const env = runtime.createTestEnv();
		try {
			const client = env.connect({});
			const answer = path => client.call(path).catch(error => error.code);
			const second = first === 'pub/a' ? 'adm/a' : 'pub/a';
			const expected = path => path === 'pub/a' ? 'row' : 'UNAUTHENTICATED';
			expect(await answer(first)).toBe(expected(first));
			expect(await answer(second)).toBe(expected(second));
			expect(await answer(first)).toBe(expected(first));
		} finally {
			env.cleanup();
		}
	}, 30_000);

	it.each(['pub', 'adm'])('keeps test registrations distinct when %s registers first', async first => {
		const env = createTestEnv();
		try {
			const shared = live.public(live(() => 'row'));
			const modules = {
				pub: { a: shared },
				adm: { _guard: guard({ authenticated: true }), a: shared }
			};
			for (const name of [first, first === 'pub' ? 'adm' : 'pub']) env.register(name, modules[name]);
			const visitor = env.connect({});
			expect(await visitor.call('pub/a')).toBe('row');
			await expect(visitor.call('adm/a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		} finally {
			env.cleanup();
		}
	});

	it.each(['pub', 'adm'])('uses each file guard for an upload when %s registers first', async first => {
		const env = createTestEnv();
		try {
			const shared = live.public(live.upload(async ctx => {
				for await (const _chunk of ctx.stream) { /* consume the input */ }
				return 'row';
			}));
			const modules = {
				pub: { up: shared },
				adm: { _guard: guard({ authenticated: true }), up: shared }
			};
			for (const name of [first, first === 'pub' ? 'adm' : 'pub']) env.register(name, modules[name]);
			const visitor = env.connect({});
			await expect(visitor.upload('pub/up', new Uint8Array([1]))).resolves.toBe('row');
			await expect(visitor.upload('adm/up', new Uint8Array([1]))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		} finally {
			env.cleanup();
		}
	});

	it('uses a room action parent module for its guard', async () => {
		const env = createTestEnv();
		try {
			const check = vi.fn(() => false);
			env.register('adm', {
				_guard: guard(check),
				board: live.room({ topic: (_ctx, id) => 'board:' + id, topicArgs: 1, init: () => [], actions: { act: () => 'row' } })
			});
			await expect(env.connect({}).call('adm/board/__action/act', 'one')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
			expect(check).toHaveBeenCalledTimes(1);
		} finally {
			env.cleanup();
		}
	});
});

describe('createTestEnv with two modules of one name', () => {
	const all = () => guard({ authenticated: true }, () => {});
	const row = () => live(() => 'row');
	/** @param {...Record<string, any>} modules */
	function registered(...modules) {
		const env = createTestEnv();
		try { for (const module of modules) env.register('admin', module); } finally { env.cleanup(); }
	}

	it.each([
		['the guard comes first', { _guard: all(), a: row() }, { b: row() }],
		['the guard comes second', { a: row() }, { _guard: all(), b: row() }],
		['two guards', { _guard: all(), a: row() }, { _guard: all(), b: row() }],
		['a guard that is no function', { a: row() }, { _guard: undefined, b: row() }]
	])('refuses them when a guard would cross over: %s', (_label, first, second) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(() => registered(first, second)).toThrow(/two modules with the name 'admin'/);
	});

	it('keeps the first module and its guard in force after the refusal', async () => {
		const env = createTestEnv();
		try {
			env.register('admin', { _guard: all(), a: row() });
			expect(() => env.register('admin', { _guard: guard(() => {}), b: row() })).toThrow();
			expect(await env.connect({}).call('admin/a').catch(error => error.code)).toBe('UNAUTHENTICATED');
			expect(await env.connect({ id: 'u' }).call('admin/a')).toBe('row');
		} finally {
			env.cleanup();
		}
	});

	it('takes a newer version of a module, and a module in parts', () => {
		registered({ _guard: all(), a: row() }, { _guard: all(), a: row(), b: row() }, { _guard: all(), a: row(), b: row() });
		registered({ a: row() }, { b: row() });
		const shared = all();
		registered({ _guard: shared, a: row() }, { _guard: shared, b: row() });
	});
});
