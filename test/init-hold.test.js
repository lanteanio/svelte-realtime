// A built server takes connections while init in src/hooks.ws.js still runs. The
// first call loads every live file with a redaction policy or middleware, and
// such a file may use at its top what init prepares. Loaded too early it would
// fail until the restart, because Node keeps a failed import.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { compileModule } from 'svelte/compiler';
import { parse } from '@babel/parser';
import { execFileSync, removeFixture } from './process-fixtures.js';
import { _holdInit } from '../src/vite/hooks-exports.js';
import { _holdLiveImports } from '../src/vite/scanner.js';

it('holds literal live imports without changing comments, shared modules, or the scope of options', () => {
	const source = `// import('$live/comment')
const __importLiveModule = 'local';
export const load = async () => [import('$live/item'), import(\`$live/other\`), import('$live/item.shared.js'), __importLiveModule];`;
	const held = _holdLiveImports(source);
	expect(held).toContain("__importLiveModule_(() => import('$live/item'))");
	expect(held).toContain("__importLiveModule_(() => import(`$live/other`))");
	expect(held).toContain("// import('$live/comment')");
	expect(held).toContain(", import('$live/item.shared.js'), __importLiveModule]");
	expect(compileModule(held, { generate: 'server', filename: 'helper.svelte.js' }).js.code).toContain('import(');
	const options = `export const load = async () => import('$live/a', {with: await options()});`;
	expect(_holdLiveImports(options)).toBeNull();
	expect(_holdLiveImports("export const load = () => import('\\u0024live/data');")).toContain('__importLiveModule(() => import(');
	const nested = _holdLiveImports("export const load = () => import('$live/a', {with: (import('$live/meta')).metadata});");
	expect(nested).toContain("import('$live/meta')");
	expect(() => parse(nested, { sourceType: 'module' })).not.toThrow();
});

const VITE = resolve('node_modules/vite/bin/vite.js');
const APP = {
	'package.json': '{"type":"module"}',
	'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
export default { plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws(), realtime({ typedImports: false, devtools: false })] };
`,
	'src/app.html': '<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>',
	'src/live/other.js': "import { live } from 'svelte-realtime/server';\nexport const ping = live.public(async () => 'pong');\nexport const plain = live.stream('plain', async () => [], { public: true });\n",
	'src/live/members.js': `import { live } from 'svelte-realtime/server';
const rows = globalThis.db.rows;
export const list = live.stream('members', async () => rows(), { public: true, piiRedact: { fields: { email: 'omit' } } });
export const count = live.public(async () => rows().length);
`,
	'src/routes/+page.server.js': `import { plain } from '$live/other';
export const load = async ({ platform, url }) => {
	if (!url.searchParams.has('members')) return { rows: await plain.load(platform) };
	const { list } = await import('$live/members');
	return { rows: await list.load(platform) };
};
`,
	'src/routes/+page.svelte': '<script>let { data } = $props();</script>{data.rows.length} rows'
};
// This one has no stream policy, and waits for the end of init all the same.
const LIMITS = `import { live } from 'svelte-realtime/server';
const rows = globalThis.db.rows;
live.rateLimits({ default: { points: 100, window: 1000 } });
export const list = live.stream('members', async () => rows().map(({ id }) => ({ id })), { public: true });
export const count = live.public(async () => rows().length);
`;
const PREPARE = "await new Promise((done) => setTimeout(done, 1500)); globalThis.db = { rows: () => [{ id: 1, email: 'SECRET' }] };";
const HOOKS = {
	'own setup before realtime().init': `const hooks = realtime();
export const { open, message, close, unsubscribe, shutdown } = hooks;
export async function init(ctx) { ${PREPARE} await hooks.init(ctx); await list(ctx.platform); console.log('INIT DONE'); }
`,
	'own setup after realtime().init': `const hooks = realtime();
export const { open, message, close, unsubscribe, shutdown } = hooks;
export const init = async (ctx) => { await hooks.init(ctx); ${PREPARE} await list(ctx.platform); console.log('INIT DONE'); };
`
};

async function freePort() {
	const server = createServer().listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address();
	await new Promise((done) => server.close(done));
	return port;
}

describe.each(Object.entries(HOOKS))('%s', (order, hooks) => {
	let root;
	beforeAll(() => {
		root = mkdtempSync(resolve('test/__init-hold-'));
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(resolve('.'), join(root, 'node_modules/svelte-realtime'), 'junction');
		// init reads a stream of another file itself, which must not wait for init.
		const files = { ...APP, ...(order.includes('after') ? { 'src/live/members.js': LIMITS } : {}), 'src/hooks.ws.js': `import { realtime } from 'svelte-realtime/server';\nconst list = async (platform) => (await import('$live/other')).plain.load(platform);\n${hooks}` };
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(dirname(join(root, name)), { recursive: true });
			writeFileSync(join(root, name), text);
		}
	});
	afterAll(() => {
		unlinkSync(join(root, 'node_modules/svelte-realtime'));
		removeFixture(root, '__init-hold-', resolve('test'));
	});

	it('answers what arrives early once init has ended, and the file works', async () => {
		const port = await freePort();
		const env = { ...process.env, NODE_ENV: undefined, VITEST: undefined, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}` };
		execFileSync(process.execPath, [VITE, 'build'], { cwd: root, env, stdio: 'pipe', timeout: 90_000 });
		const child = spawn(process.execPath, ['build'], { cwd: root, env, windowsHide: true });
		const started = Date.now();
		const ended = once(child, 'exit');
		let log = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log += chunk; });
		try {
			let socket;
			await expect.poll(async () => {
				socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { origin: env.ORIGIN } });
				return Promise.race([once(socket, 'open').then(() => true), once(socket, 'error').then(() => false)]);
			}, { timeout: 20_000, interval: 20 }).toBe(true).catch((error) => { throw new Error(log, { cause: error }); });
			const answers = new Map();
			socket.addEventListener('message', ({ data }) => {
				const frame = JSON.parse(data);
				if (frame.topic === '__rpc') answers.get(frame.event)?.(frame.data);
			});
			let next = 0;
			const call = (rpc, stream) => new Promise((resolve) => {
				const id = 'c' + ++next;
				answers.set(id, ({ ok, data, code }) => resolve(ok ? data?.data ?? data : code));
				socket.send(JSON.stringify({ rpc, id, args: [], ...(stream ? { stream: true } : {}) }));
			});
			expect(log).not.toContain('INIT DONE');
			const readMembers = async () => {
				const response = await fetch(env.ORIGIN + '/?members');
				expect(response.status, log).toBe(200);
				return response.text();
			};
			const early = Promise.all([call('other/ping'), call('members/count'), call('members/list', true), fetch(env.ORIGIN).then((page) => page.text()), readMembers()]);
			const [ping, count, list, page, members] = await early;
			expect([ping, count, list], log).toEqual(['pong', 1, [{ id: 1 }]]);
			expect(page).toContain('0 rows');
			expect(members).toContain('1 rows');
			expect(await readMembers()).toContain('1 rows');
			expect(log).toContain('INIT DONE');
			// init read a stream itself, which would hang if it waited for its own end.
			expect(Date.now() - started).toBeLessThan(20_000);
			expect(await call('members/count')).toBe(1);
			expect(log).not.toContain('lazy.registration.failed');
		} finally {
			child.kill('SIGKILL');
			await ended;
		}
	}, 120_000);
});

it.each([
	["export async function init(ctx) {}", '\ninit = $holdForInit(init);\n'],
	['export const init = async (ctx) => {};', 'export const init = $holdForInit((async (ctx) => {}));'],
	['export const { open, init, ...rest } = realtime();', 'export const { open, init, ...rest } = $holdForInit((realtime()));'],
	['const { init: start } = realtime();\nexport { start as init };', 'const { init: start } = $holdForInit((realtime()));'],
	['function boot() {}\nexport { boot as init };', '\nboot = $holdForInit(boot);\n'],
	["export { open, init, close } from './boot.js';", "import { init as $init } from \"./boot.js\"; export { open,   close } from './boot.js';\nconst $heldInit = $holdForInit($init);\nexport { $heldInit as init };"],
	["export { open, init /* first */, close } from './boot.js';", "export { open,  /* first */  close } from './boot.js';"],
	["export { boot as init } from './boot.js';", 'import { boot as $init } from "./boot.js"; export {  } from'],
	["export { default as init } from './boot.js';", 'import { default as $init } from "./boot.js"; export {  } from'],
	["import { boot } from './boot.js';\nexport { boot as init, other };\nconst other = 1;", 'export {   other };\nconst other = 1;\nconst $heldInit = $holdForInit(boot);\nexport { $heldInit as init };'],
	["export * from './boot.js';", null],
	["export type { init } from './boot.js';", null],
	['const init = 1;\nexport const { open } = realtime();', null]
])('finds the exported init hook: %s', (code, expected) => {
	const held = _holdInit(code, 'hooks.ws.ts');
	if (expected === null) expect(held).toBeNull();
	else {
		expect(held).toContain(expected);
		expect(_holdInit(held, 'hooks.ws.ts')).toBeNull();
	}
});
