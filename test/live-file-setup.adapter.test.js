// live.middleware() at the top of a file in src/live counts for every call. The
// built registry imports live files at their first call, so it has to load such
// a file before it answers any call, and to refuse calls when it cannot. The
// app is built by Vite and served by the native test server.

import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { build } from 'vite';
import svelteRealtime from '../src/vite.js';
import { _generateRegistry } from '../src/vite/codegen-registry.js';

// The built registry and the hooks below share the runtime that Node loads,
// not the copy of Vitest.
const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
const packageRoot = fileURLToPath(new URL('../', import.meta.url));

const CHECK = `live.middleware(async (ctx, next) => {
	if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Login required');
	return next();
});
`;
const HEAD = "import { live, LiveError } from 'svelte-realtime/server';\n";
const ACCOUNT = 'export const me = live(async (ctx) => ({ id: ctx.user.id }));\n';
const ORDERS = `import { live } from 'svelte-realtime/server';
const orders = [{ id: 1 }];
export const list = live.public(async () => orders);
export const feed = live.stream('orders', async () => orders);
`;

let root, runtime, server, warnings;
const sockets = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	runtime?._resetMiddleware();
	runtime?._resetRateLimits();
	runtime?.live.rateLimits(null);
	runtime?._prepareHmr();
	server = runtime = undefined;
	vi.restoreAllMocks();
	if (root) {
		unlinkSync(join(root, 'node_modules/svelte-realtime'));
		rmSync(root, { recursive: true, force: true });
		root = undefined;
	}
});

/** Build an app with these files in src/ and serve it. */
async function serve(files) {
	root = mkdtempSync(join(tmpdir(), 'realtime-setup-'));
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(packageRoot, join(root, 'node_modules/svelte-realtime'), 'junction');
	mkdirSync(join(root, 'src/live'), { recursive: true });
	writeFileSync(join(root, 'package.json'), '{"type":"module"}');
	writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\n");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(root, 'src', name), text);
	await build({
		root, configFile: false, logLevel: 'silent',
		plugins: [svelteRealtime({ typedImports: false, devtools: false })],
		build: { ssr: true, rollupOptions: { output: { entryFileNames: '[name].mjs' } } }
	});
	warnings = [];
	for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation((...args) => { warnings.push(args.join(' ')); });
	runtime = await nativeImport(pathToFileURL(join(packageRoot, 'src/server.js')).href);
	runtime._resetLifecycle();
	await nativeImport(pathToFileURL(join(root, 'dist/__live-registry.mjs')).href);
	server = await createTestServer({ handler: { ...runtime.realtime(), upgrade: ({ url }) => (url.includes('alice') ? { id: 'alice' } : {}) } });
}

async function connect(query = '') {
	const socket = new WebSocket(server.wsUrl + query);
	sockets.push(socket);
	const waiting = new Map();
	socket.addEventListener('message', ({ data }) => {
		const frame = JSON.parse(data);
		for (const reply of frame.batch ?? (frame.topic === '__rpc' ? frame.data?.batch ?? [{ id: frame.event, ...frame.data }] : [])) waiting.get(reply.id)?.(reply);
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	let last = 0;
	const answer = (id) => new Promise((resolve) => waiting.set(id, resolve));
	return {
		call(rpc, more = {}) {
			const id = 'c' + ++last;
			const reply = answer(id);
			socket.send(JSON.stringify({ rpc, id, args: [], ...more }));
			return reply;
		},
		batch(rpc) {
			const id = 'b' + ++last;
			const reply = answer(id);
			socket.send(JSON.stringify({ batch: [{ rpc, id, args: [] }] }));
			return reply;
		}
	};
}

describe('a login check in a live file of a built app', () => {
	it.each([
		['next to a function', { 'live/account.js': HEAD + CHECK + ACCOUNT }],
		['in a file without exports', { 'live/account.js': HEAD + ACCOUNT, 'live/check.js': HEAD + CHECK }],
		['taken out of live first', { 'live/account.js': HEAD + 'const { middleware } = live;\n' + CHECK.replace('live.', '') + ACCOUNT }],
		['renamed import', { 'live/account.js': HEAD + "import { live as l } from 'svelte-realtime/server';\n" + CHECK.replace('live.middleware', 'l.middleware') + ACCOUNT }],
		['local alias', { 'live/account.js': HEAD + 'const rt = live;\n' + CHECK.replace('live.middleware', 'rt.middleware') + ACCOUNT }],
		['helper before its alias', { 'live/account.js': HEAD + 'function install() {\n' + CHECK.replace('live.middleware', 'rt.middleware') + '}\nconst rt = live;\ninstall();\n' + ACCOUNT }],
		['arrow before its alias', { 'live/account.js': HEAD + 'const install = () => {\n' + CHECK.replace('live.middleware', 'rt.middleware') + '};\nconst rt = live;\ninstall();\n' + ACCOUNT }],
		['bracket access', { 'live/account.js': HEAD + CHECK.replace('live.middleware', "live['middleware']") + ACCOUNT }],
		['TypeScript cast', { 'live/account.ts': HEAD + CHECK.replace('live.middleware', '(live as any).middleware') + ACCOUNT }],
		['comment between object and method', { 'live/account.js': HEAD + CHECK.replace('live.middleware', 'live /* setup */ .middleware') + ACCOUNT }]
	])('refuses a visitor without a session from the first call: %s', async (_, files) => {
		await serve({ 'live/orders.js': ORDERS, ...files });
		const stranger = await connect();
		expect(await stranger.call('orders/list')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(await stranger.call('orders/feed', { stream: true })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(await stranger.batch('orders/list')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		const alice = await connect('?alice');
		expect(await alice.call('orders/list')).toMatchObject({ ok: true, data: [{ id: 1 }] });
		expect(await alice.call('account/me')).toMatchObject({ ok: true, data: { id: 'alice' } });
		expect(warnings.join('\n')).not.toContain('middleware');
	});

	it('refuses the first read of a stream with .load()', async () => {
		await serve({ 'live/orders.js': ORDERS, 'live/account.js': HEAD + CHECK + ACCOUNT });
		await expect(runtime.__directCall('orders/feed', [], server.platform, { user: {} })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
		await expect(runtime.__directCall('orders/feed', [], server.platform, { user: { id: 'alice' } })).resolves.toEqual([{ id: 1 }]);
	});

	it('refuses every call when the file cannot be loaded', async () => {
		await serve({ 'live/orders.js': ORDERS, 'live/account.js': HEAD + "throw new Error('no DATABASE_URL');\n" + CHECK + ACCOUNT });
		for (const client of [await connect(), await connect('?alice')]) {
			for (let i = 0; i < 2; i++) expect(await client.call('orders/list')).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
			expect(await client.call('orders/feed', { stream: true })).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		}
		const refusal = warnings.filter((line) => line.includes('Every call is refused, because its check is missing'));
		expect(refusal).toEqual([expect.stringMatching(/"path":"account"/)]);
		expect(refusal[0]).toContain('no DATABASE_URL');
		expect(refusal[0]).toContain('loaded it before init had finished. Prepare that in init of src/hooks.server.');
	});

	it('refuses every call when an aliased middleware file cannot be loaded', async () => {
		await serve({
			'live/orders.js': ORDERS,
			'live/account.js': HEAD + "throw new Error('no DATABASE_URL');\nconst rt = live;\n" + CHECK.replace('live.middleware', 'rt.middleware') + ACCOUNT
		});
		for (const client of [await connect(), await connect('?alice')]) {
			expect(await client.call('orders/list')).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		}
		expect(warnings.join('\n')).toContain('"path":"account"');
	});

	it('says once that a check came too late when an imported file registers it', async () => {
		await serve({
			'live/orders.js': ORDERS,
			'check.js': HEAD + CHECK,
			'live/account.js': "import '../check.js';\n" + HEAD + ACCOUNT
		});
		const stranger = await connect();
		expect(await stranger.call('orders/list')).toMatchObject({ ok: true });
		expect(await stranger.call('account/me')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(await stranger.call('orders/list')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(warnings.filter((line) => line.includes('Call live.middleware() in src/hooks.ws.js'))).toHaveLength(1);
	});
});

it('applies the rate limits of a live file from the first call', async () => {
	const limits = 'live.rateLimits({ default: { points: 2, window: 60_000 } });\n';
	await serve({ 'live/orders.js': ORDERS, 'live/limits.js': HEAD + limits + ACCOUNT });
	const alice = await connect('?alice');
	expect(await alice.call('orders/list')).toMatchObject({ ok: true });
	expect(await alice.call('orders/list')).toMatchObject({ ok: true });
	expect(await alice.call('orders/list')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
});

it('keeps serving when a file with rate limits only cannot be loaded', async () => {
	await serve({ 'live/orders.js': ORDERS, 'live/limits.js': HEAD + "throw new Error('broken');\nlive.rateLimits(null);\n" + ACCOUNT });
	expect(await (await connect()).call('orders/list')).toMatchObject({ ok: true });
	expect(await (await connect()).call('account/me')).toMatchObject({ ok: false });
});

it.each(['the wire', '.load()'])('redacts the first load over %s of a stream whose topic another live file redacts', async (way) => {
	const stream = (more) => "export const list = live.stream((ctx, org) => 'people:' + org, async () => [{ id: 1, email: 'ann@example.com' }]" + more + ');\n';
	await serve({ 'live/directory.js': HEAD + stream(''), 'live/members.js': HEAD + stream(", { piiRedact: { fields: { email: 'mask' } } }") });
	const rows = way === '.load()' ? await runtime.__directCall('directory/list', ['a'], server.platform, { user: null })
		: (await (await connect()).call('directory/list', { args: ['a'], stream: true })).data;
	expect(rows).toEqual([{ id: 1, email: '***' }]);
});

describe('the registry', () => {
	const setupLines = (source) => {
		root = mkdtempSync(join(tmpdir(), 'realtime-setup-'));
		mkdirSync(join(root, 'node_modules/svelte-realtime'), { recursive: true });
		writeFileSync(join(root, 'a.js'), source);
		const lines = _generateRegistry(root, 'src/live', null, false).split('\n').filter((line) => line.startsWith('__registerSetup('));
		rmSync(root, { recursive: true, force: true });
		root = undefined;
		return lines;
	};

	it.each([
		['live.middleware(fn)', 'live.middleware(fn);', true],
		['live\n  .middleware(fn)', 'live\n  .middleware(fn);', true],
		['renamed import', "import { live as l } from 'svelte-realtime/server';\nl.middleware(fn);", true],
		['local alias', 'const rt = live; rt.middleware(fn);', true],
		['helper before its alias', 'function install() { rt.middleware(fn); } const rt = live; install();', true],
		['arrow before its alias', 'const install = () => rt.middleware(fn); const rt = live; install();', true],
		['bracket access', "live['middleware'](fn);", true],
		['TypeScript cast', '(live as any).middleware(fn);', true],
		['comment between object and method', 'live /* setup */ .middleware(fn);', true],
		['live.rateLimits()', 'live.rateLimits({});', false],
		['live.admission()', 'live.admission(null);', false],
		['a piiRedact policy', "export const a = live.stream('t', fn, { piiRedact });", false],
		['two names taken out of live', 'const { middleware, admission } = live;', true],
		['a mention in a comment', '// call live.middleware() in hooks.ws.js', false]
	])('loads a file early for %s', (_, source, middleware) => {
		expect(setupLines(HEAD + source + '\n' + ACCOUNT)).toEqual([expect.stringMatching(new RegExp('^__registerSetup\\("a", __L\\(\\(\\) => import\\(.+\\)\\.then\\(\\(\\) => null\\)\\), ' + middleware + '\\);$'))]);
	});

	it.each([
		['plain functions', ACCOUNT],
		['a rate limit around one function', 'export const a = live.rateLimit({ points: 5, window: 1000 }, fn);'],
		['middleware of something else', 'export const a = live(async () => app.middleware());'],
		['a string mentioning bracket access', 'const example = "live[\\\'middleware\\\']()";'],
		['a shadowed live parameter', "function unused(live) { live['middleware'](fn); }"],
		['a shadowed for-of binding', "for (const live of []) live['middleware'](fn);"],
		['a shadowed for-in binding', "for (const live in {}) live['middleware'](fn);"],
		['a shadowed for binding', "for (const live = null; false;) live['middleware'](fn);"],
		['a shadowed switch binding', "switch (0) { case 1: const live = { middleware() {} }; live['middleware'](fn); }"]
	])('stays as it is for %s', (_, source) => {
		expect(setupLines(HEAD + source)).toEqual([]);
	});

	it('names a live file when a possible middleware call cannot be inspected', () => {
		const dir = mkdtempSync(join(tmpdir(), 'realtime-setup-'));
		try {
			mkdirSync(join(dir, 'node_modules/svelte-realtime'), { recursive: true });
			writeFileSync(join(dir, 'account.js'), HEAD + 'live.middleware(');
			expect(() => _generateRegistry(dir, 'src/live', null, false)).toThrow(/src\/live\/account\.js: cannot inspect a possible live\.middleware\(\) call/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
