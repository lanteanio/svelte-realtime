// The build reads the kind of an endpoint from the text of the live module. A
// name with one value is followed. An export whose upload, binary function or
// stream comes from another module gets a warning that says so.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { build } from 'vite';
import svelteRealtime from '../src/vite.js';
import { _codeCache, _fileCache, _warnedExports } from '../src/vite/source-cache.js';
import { __register, _resetRateLimits, _unregisterForTest, live, realtime } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

const LIB = `import { live } from 'svelte-realtime/server';
export const up = live.upload(async (ctx) => 1);
export const bin = live.binary(async (ctx, buffer) => 1);
export const feed = live.stream('t', async () => []);
export const plain = async (ctx) => 1;
export const rpc = live(plain);
export default live.upload(async (ctx) => 2);
const inner = live.breaker({ breaker }, live.upload(async (ctx) => 3));
export { inner as 'late-name', inner as renamed };
`;
const HEAD = `import { live, guard } from 'svelte-realtime/server';\nexport const _guard = guard(() => {});\nconst limits = { points: 5, window: 1000 };\n`;

let root;
let warn;

beforeEach(() => {
	for (const cache of [_codeCache, _fileCache, _warnedExports]) cache.clear();
	root = mkdtempSync(resolve(tmpdir(), 'realtime-unread-'));
	mkdirSync(resolve(root, 'src/live'), { recursive: true });
	mkdirSync(resolve(root, 'src/lib'));
	writeFileSync(resolve(root, 'src/lib/files.js'), LIB);
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	warn.mockRestore();
	rmSync(root, { recursive: true, force: true });
});

const resolver = vi.fn(async (from, importer) => from.startsWith('.') ? { id: resolve(dirname(importer), from) } : null);

/** The client stub line of the export `a`, and what the build printed. */
async function stub(source, files = {}) {
	for (const [name, text] of Object.entries(files)) writeFileSync(resolve(root, 'src/lib', name), text);
	writeFileSync(resolve(root, 'src/live/files.js'), HEAD + source);
	const plugin = svelteRealtime({ dir: 'src/live' });
	plugin.configResolved({ root, build: {} });
	resolver.mockClear();
	const code = plugin.load.call({ resolve: resolver }, '\0live:files', {});
	const text = await code;
	return {
		line: text.split('\n').find(line => line.startsWith('export const a ')),
		warnings: warn.mock.calls.map(([message]) => String(message)),
		waited: typeof code !== 'string'
	};
}

const wrap = (value) => `live.rateLimit(limits, ${value})`;

describe('a name that is given one value', () => {
	it.each([
		['let', 'let up = live.upload(async (ctx) => 1);', '__upload('],
		['var', 'var up = live.upload(async (ctx) => 1);', '__upload('],
		['a later assignment', 'let up;\nup = live.upload(async (ctx) => 1);', '__upload('],
		['a first assignment', 'let up;\nup ??= live.upload(async (ctx) => 1);', '__upload('],
		['a chain of names', 'let first = live.upload(async (ctx) => 1);\nlet up = first;', '__upload('],
		['a typed name', 'let up = (live.upload(async (ctx) => 1));', '__upload(']
	])('is followed: %s', async (_, declaration, expected) => {
		const { line, warnings, waited } = await stub(`${declaration}\nexport const a = ${wrap('up')};\n`);
		expect(line).toContain(expected);
		expect(warnings).toEqual([]);
		expect(waited).toBe(false);
	});

	it('keeps the timeout of the upload', async () => {
		const { line } = await stub(`let up = live.upload(async (ctx) => 1, { timeout: 7000 });\nexport const a = ${wrap('up')};\n`);
		expect(line).toBe('export const a = __upload("files/a", {"timeout":7000});');
	});

	it('is followed for streams and binary functions', async () => {
		const stream = await stub("let feed = live.stream('t', async () => [], { merge: 'set' });\nexport const a = live.gate(() => true, feed);\n");
		expect(stream.line).toContain('__stream("files/a", {"merge":"set"');
		_fileCache.clear();
		const binary = await stub('let bin = live.binary(async (ctx, buffer) => 1);\nexport const a = live.public(bin);\n');
		expect(binary.line).toContain('__binaryRpc(');
		expect(binary.warnings).toEqual([]);
	});
});

describe('a name that can change', () => {
	it.each([
		['=', 'let up = live.upload(async (ctx) => 1);\nif (process.env.X) up = async (ctx) => 2;'],
		['??=', 'let up = live.upload(async (ctx) => 1);\nup ??= null;'],
		['+=', 'let up = live.upload(async (ctx) => 1);\nup += 1;'],
		['++', 'let up = live.upload(async (ctx) => 1);\nup++;'],
		['[up] =', 'let up = live.upload(async (ctx) => 1);\n[up] = [1];'],
		['({ x: up = 1 } =', 'let up = live.upload(async (ctx) => 1);\n({ x: up = 1 } = {});'],
		['for (up of', 'let up = live.upload(async (ctx) => 1);\nfor (up of []);'],
		['in a function', 'let up = live.upload(async (ctx) => 1);\nexport const _set = () => { up = null; };'],
		['two declarations', 'var up = live.upload(async (ctx) => 1);\nvar up = 1;'],
		['a conditional', 'const up = process.env.X ? async (ctx) => 2 : live.upload(async (ctx) => 1);'],
		['a default', 'const up = globalThis.custom ?? live.upload(async (ctx) => 1);']
	])('is not followed and reported: %s', async (_, declaration) => {
		const { line, warnings } = await stub(`${declaration}\nexport const a = ${wrap('up')};\n`);
		expect(line).toContain('__rpc(');
		expect(warnings.filter(text => text.includes("'a'"))).toEqual([
			"[svelte-realtime] src/live/files exports 'a', which needs an upload stub but does not get one: its live.upload() is held in a name or an object that can change. Declare the live.upload(...) in this file, in a const.\n  See: https://svti.me/uploads"
		]);
	});

	it('is reported for a member of an object', async () => {
		const { warnings } = await stub(`const own = { up: live.upload(async (ctx) => 1) };\nexport const a = ${wrap('own.up')};\n`);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('needs an upload stub');
	});

	it('stays silent when every value is a plain handler', async () => {
		const { line, warnings } = await stub(`let fn = async (ctx) => 1;\nfn = async (ctx) => 2;\nexport const a = ${wrap('fn')};\n`);
		expect(line).toContain('__rpc(');
		expect(warnings).toEqual([]);
	});
});

describe('an imported endpoint', () => {
	it.each([
		['a named import', "import { up } from '../lib/files.js';", 'up'],
		['a renamed import', "import { up as other } from '../lib/files.js';", 'other'],
		['a default import', "import up from '../lib/files.js';", 'up'],
		['a namespace', "import * as lib from '../lib/files.js';", 'lib.up'],
		['an export under another name', "import { renamed } from '../lib/files.js';", 'renamed'],
		['an export under a string name', "import { 'late-name' as up } from '../lib/files.js';", 'up'],
		['a local alias', "import { up } from '../lib/files.js';\nconst alias = up;", 'alias'],
		['a re-export', "import { sent } from '../lib/index.js';", 'sent'],
		['a re-export of everything', "import { up } from '../lib/all.js';", 'up'],
		['an import that is exported again', "import { up } from '../lib/again.js';", 'up']
	])('is reported when an upload is wrapped: %s', async (_, head, value) => {
		const { line, warnings } = await stub(`${head}\nexport const a = ${wrap(value)};\n`, {
			'index.js': "export { up as sent } from './files.js';\n",
			'all.js': "export * from './all.js';\nexport * from './files.js';\n",
			'again.js': "import { up } from './files.js';\nexport { up };\n"
		});
		expect(line).toContain('__rpc(');
		expect(warnings).toEqual([
			expect.stringMatching(/^\[svelte-realtime\] src\/live\/files exports 'a', which needs an upload stub but does not get one: its live\.upload\(\) is imported from '\.\.\/lib\/\w+\.js'\. Declare the live\.upload\(\.\.\.\) in this file\.\n {2}See: https:\/\/svti\.me\/uploads$/)
		]);
	});

	it('is reported instead of the advice to add live()', async () => {
		const { line, warnings } = await stub("import { up } from '../lib/files.js';\nexport const a = up;\n");
		expect(line).toBeUndefined();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('needs an upload stub');
	});

	it('is left to the advice about reserved names when its own name is one', async () => {
		const { warnings } = await stub("import { up } from '../lib/files.js';\nexport const _a = up;\nexport const a = live(async () => 1);\n");
		expect(warnings).toEqual([expect.stringContaining('reserved')]);
	});

	it('stays silent for a name that is only a type or comes from an external package', async () => {
		const type = await stub("import { type up } from '../lib/files.js';\nexport const a = live.lock('k', up);\n");
		expect(type.warnings).toEqual([]);
		expect(resolver).not.toHaveBeenCalled();
		_fileCache.clear();
		resolver.mockResolvedValueOnce({ id: resolve(root, 'src/lib/files.js'), external: true });
		const external = await stub("import { up } from 'files';\nexport const a = live.lock('k', up);\n");
		expect(external.warnings).toEqual([]);
	});

	it.each(['a $live module', 'a file with a query'])('is followed through the id Vite gives it: %s', async (form) => {
		writeFileSync(resolve(root, 'src/live/other.js'), LIB);
		resolver.mockResolvedValueOnce({ id: form === 'a $live module' ? '\0live:other' : resolve(root, 'src/live/other.js') + '?v=1' });
		const { warnings } = await stub("import { up } from '$live/other';\nexport const a = live.lock('k', up);\n");
		expect(warnings).toEqual([expect.stringContaining("is imported from '$live/other'")]);
	});

	it('is reported for binary functions and streams', async () => {
		const binary = await stub(`import { bin } from '../lib/files.js';\nexport const a = ${wrap('bin')};\n`);
		expect(binary.warnings).toEqual([expect.stringContaining("needs a binary stub but does not get one: its live.binary() is imported from '../lib/files.js'. Declare live.binary() in this file, around the other wrappers.")]);
		warn.mockClear();
		_fileCache.clear();
		const stream = await stub("import { feed } from '../lib/files.js';\nexport const a = live.gate(() => true, feed);\n");
		expect(stream.warnings).toEqual([expect.stringContaining('needs a live.stream() stub')]);
	});

	it('stays silent for plain handlers and for what it cannot read', async () => {
		const plain = await stub(`import { plain } from '../lib/files.js';\nexport const a = ${wrap('plain')};\n`);
		expect(plain.line).toContain('__rpc(');
		expect(resolver).toHaveBeenCalledTimes(1);
		_fileCache.clear();
		const away = await stub(`import { up } from 'some-package';\nimport { gone } from '../lib/gone.js';\nexport const a = ${wrap('up')};\nexport const b = ${wrap('gone')};\n`);
		expect(away.line).toContain('__rpc(');
		expect(plain.warnings).toEqual([]);
		expect(away.warnings).toEqual([]);
	});

	it('does not hold up a module that imports nothing it exports', async () => {
		const { waited } = await stub(`import { plain } from '../lib/files.js';\nexport const a = ${wrap('async (ctx) => plain(ctx)')};\n`);
		expect(waited).toBe(false);
		expect(resolver).not.toHaveBeenCalled();
	});

	it('is found through the aliases of a real build', async () => {
		writeFileSync(resolve(root, 'src/live/files.js'), `${HEAD}import { up } from '$lib/files';\nexport const a = ${wrap('up')};\n`);
		const entry = resolve(root, 'src/main.js');
		writeFileSync(entry, "export { a } from '$live/files';");
		await build({
			root, configFile: false, logLevel: 'silent',
			resolve: { alias: { $lib: resolve(root, 'src/lib'), 'svelte-realtime/client': resolve(import.meta.dirname, '../src/client.js') } },
			plugins: [svelteRealtime({ devtools: false })],
			build: { write: false, lib: { entry, formats: ['es'], fileName: 'main' } }
		});
		expect(warn.mock.calls.map(([text]) => text).filter(text => text.includes('upload stub'))).toEqual([
			expect.stringContaining("its live.upload() is imported from '$lib/files'")
		]);
	});
});

it('reports a binary function inside a wrapper that turns it into a plain RPC', async () => {
	const { line, warnings } = await stub(`export const a = ${wrap('live.binary(async (ctx, buffer) => 1)')};\n`);
	expect(line).toContain('__rpc(');
	expect(warnings).toEqual([expect.stringContaining('its live.binary() is wrapped by another function. Declare live.binary() in this file, around the other wrappers.')]);
});

describe('a plain call to an endpoint that reads a payload', () => {
	let env;
	beforeEach(() => { env = createTestEnv(); });
	afterEach(() => { env.cleanup(); realtime({ maskNotFound: true }); });

	it.each([
		['live.upload', (fn) => live.upload(fn), /^This is an upload endpoint/],
		['a wrapped live.upload', (fn) => live.rateLimit({ points: 5, window: 1000 }, live.upload(fn)), /^This is an upload endpoint/],
		['live.binary', (fn) => live.binary(fn), /^This is a binary endpoint/]
	])('is answered with the reason: %s', async (_, declare, message) => {
		realtime({ maskNotFound: false });
		const handler = vi.fn(async () => 1);
		env.register('files', { a: declare(handler) });
		const user = env.connect({ id: 'u' });
		await expect(user.call('files/a')).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
		await expect(user.call('files/a')).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) });
		expect(handler).not.toHaveBeenCalled();
	});

	// These wrappers answer a binary frame with "Not a binary endpoint", so the
	// plain call would be the only one that runs the function.
	it.each([
		['live.rateLimit', (fn) => live.rateLimit({ points: 5, window: 1000 }, fn)],
		['live.validated', (fn) => live.validated({ '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } }, fn)],
		['live.idempotent', (fn) => live.idempotent({ keyFrom: () => 'k' }, fn)],
		['live.lock', (fn) => live.lock('k', fn)],
		['live.scoped', (fn) => live.scoped(() => true, fn)],
		['live.breaker', (fn) => live.breaker({ breaker: { isOpen: () => false, success() {}, failure() {} } }, fn)],
		['two wrappers', (fn) => live.rateLimit({ points: 5, window: 1000 }, live.lock('k', fn))]
	])('is refused for a binary function inside %s', async (_, wrap) => {
		realtime({ maskNotFound: false });
		const handler = vi.fn(async () => 1);
		env.register('files', { a: wrap(live.binary(handler, { maxSize: 10 })) });
		const user = env.connect({ id: 'u' });
		await expect(user.call('files/a', 'x'.repeat(100))).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/^This is a binary endpoint/) });
		expect(handler).not.toHaveBeenCalled();
	});

	it.each(['upload', 'binary'])('is refused for a module that the first call loads: live.%s', async (kind) => {
		realtime({ maskNotFound: false });
		const handler = vi.fn(async () => 1), endpoint = live[kind](handler), loader = async () => endpoint;
		loader.__lazy = true;
		__register('late/a', loader, 'late');
		try {
			const user = env.connect({ id: 'u' });
			for (let i = 0; i < 2; i++) await expect(user.call('late/a')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
			expect(handler).not.toHaveBeenCalled();
		} finally { _unregisterForTest('late/a'); }
	});

	it.each([true, false])('uses up the rate limit of the path, unknown paths masked: %s', async (maskNotFound) => {
		realtime({ maskNotFound });
		live.rateLimits({ default: { points: 2, window: 60_000 } });
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const handler = vi.fn(async () => 1);
			env.register('files', { a: live.binary(handler) });
			const user = env.connect({ id: 'u' });
			for (let i = 0; i < 2; i++) await expect(user.call('files/a')).rejects.toMatchObject({ code: maskNotFound ? 'FORBIDDEN' : 'INVALID_REQUEST' });
			await expect(user.binary('files/a', new Uint8Array([1]))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
			expect(handler).not.toHaveBeenCalled();
		} finally {
			_resetRateLimits();
			live.rateLimits(null);
			vi.restoreAllMocks();
		}
	});

	it('does not tell the caller what the path is when unknown paths are masked, but logs it in development', async () => {
		realtime({ maskNotFound: true });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		env.register('files', { a: live.upload(async () => 1) });
		await expect(env.connect({ id: 'u' }).call('files/a')).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Access denied' });
		expect(warn.mock.calls.map(args => String(args[0])).filter(line => line.includes('rpc.path.wrong-kind'))).toEqual([expect.stringMatching(/files\/a.*This is an upload endpoint/s)]);
		warn.mockRestore();
	});
});
