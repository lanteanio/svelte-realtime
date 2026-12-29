// A live file with a stream policy may use at its top what the init of the app
// prepares, wherever init does that: before realtime().init, beside it or after
// it. The file loads once init has ended. What is published meanwhile waits for
// it, and no row goes out without its policy.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, removeFixture } from './process-fixtures.js';

// Its packages have what the development server of the adapter needs: npm ci --prefix test/fixture
const FIXTURE = resolve('test/fixture');
const VITE = join(FIXTURE, 'node_modules/vite/bin/vite.js');
const RUN = "await new Promise((done) => setTimeout(done, 800)); globalThis.db = { rows: () => [{ id: 1, email: 'SECRET' }] };";
const PUB = "ctx.platform.publish('members', 'created', { id: 2, email: 'SECRET' }); console.log('INIT DONE');";
const ORDERS = {
	'after realtime().init': `await hooks.init(ctx); ${RUN} ${PUB}`,
	'side by side': `await Promise.all([hooks.init(ctx), (async () => { ${RUN} })()]); ${PUB}`,
	'realtime().init not awaited': `hooks.init(ctx); ${RUN} ${PUB}`,
	'before realtime().init': `${RUN} await hooks.init(ctx); ${PUB}`,
	'setCronPlatform first': `setCronPlatform(ctx.platform); ${RUN} ${PUB}`,
	'in hooks.server': `await hooks.init(ctx); ${PUB}`
};
const SLOW = `await hooks.init(ctx); ${RUN.replace('800', '34_000')} ${PUB}`;
const INIT = `import { realtime, setCronPlatform } from 'svelte-realtime/server';
const hooks = realtime();
export const { message, close, unsubscribe, shutdown } = hooks;
// A connection that hears the topic without a stream.
export async function open(ws, ctx) { await hooks.open(ws, ctx); await ctx.platform.subscribe(ws, 'members'); }
const ORDERS = { ${Object.entries({ ...ORDERS, slow: SLOW, 'imported by hooks.server': ORDERS['in hooks.server'], 'a page during init': `await hooks.init(ctx); ${RUN.replace('800', '4_000')} ${PUB}`, 'slow without rows': SLOW.replace(PUB, "console.log('INIT DONE');") }).map(([name, body]) => `${JSON.stringify(name)}: async (ctx) => { ${body} }`).join(',\n')} };
export async function init(ctx) { await ORDERS[process.env.ORDER](ctx); }
`;
const APP = {
	'package.json': '{"type":"module"}',
	'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
export default { cacheDir: '.vite-' + (process.env.ORDER ?? 'build').replace(/\\W+/g, '-'), resolve: { dedupe: ['svelte', 'svelte-adapter-uws'] }, plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws(), realtime({ typedImports: false, devtools: false })] };
`,
	'src/app.html': '<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>',
	'src/hooks.server.js': `export async function init() { if (process.env.ORDER === 'in hooks.server') { ${RUN} } }\n`,
	'src/live/other.js': "import { live } from 'svelte-realtime/server';\nconst named = (fn) => async (ctx) => fn(ctx);\nexport const ping = live.public(named(async () => 'pong'));\n",
	'src/live/members.js': `import { live } from 'svelte-realtime/server';
const rows = globalThis.db.rows;
export const list = live.stream('members', async () => rows(), { public: true, merge: 'crud', key: 'id', piiRedact: { fields: { email: 'omit' } } });
`,
	'src/routes/+page.svelte': '<h1>App</h1>',
	'src/routes/pub/+server.js': "export const GET = ({ platform, url }) => { platform.publish('members', 'created', { id: Number(url.searchParams.get('id')), email: 'SECRET' }); return new Response('sent'); };\n"
};

/** @param {Record<string, string>} files @param {(root: () => string) => void} tests */
function withApp(files, tests) {
	/** @type {string} */
	let root;
	beforeAll(() => {
		root = mkdtempSync(join(FIXTURE, '__init-order-'));
		for (const [name, text] of Object.entries({ ...APP, ...files })) {
			mkdirSync(dirname(join(root, name)), { recursive: true });
			writeFileSync(join(root, name), text);
		}
		execFileSync(process.execPath, [VITE, 'build'], { cwd: root, env: { ...process.env, NODE_ENV: undefined, VITEST: undefined }, stdio: 'pipe', timeout: 90_000 });
	}, 120_000);
	afterAll(() => removeFixture(root, '__init-order-', FIXTURE));
	tests(() => root);
}

async function freePort() {
	const probe = createServer().listen(0, '127.0.0.1');
	await once(probe, 'listening');
	const { port } = probe.address();
	await new Promise((done) => probe.close(done));
	return port;
}

/** @param {string} root @param {string} order @param {'build' | 'dev'} mode @param {(app: any) => Promise<void>} use */
async function withServer(root, order, mode, use) {
	const port = await freePort(), origin = `http://127.0.0.1:${port}`;
	const args = mode === 'dev' ? [VITE, 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'] : ['build'];
	const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, env: { ...process.env, NODE_ENV: undefined, VITEST: undefined, HOST: '127.0.0.1', PORT: String(port), ORIGIN: origin, ORDER: order } });
	const ended = once(child, 'exit');
	let log = '';
	for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log += chunk; });
	/** @type {string[]} */
	const frames = [];
	let socket, next = 0;
	const app = {
		frames,
		log: () => log,
		exitCode: () => ended.then(([code]) => code),
		connect: async () => {
			for (const until = Date.now() + 30_000; ; await new Promise((done) => setTimeout(done, 20))) {
				if (child.exitCode !== null || Date.now() > until) throw new Error('No connection');
				socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { origin } });
				socket.onmessage = ({ data }) => frames.push(data);
				if (await Promise.race([once(socket, 'open').then(() => true), once(socket, 'error').then(() => false), new Promise((done) => setTimeout(done, 10_000))])) return;
				socket.close();
			}
		},
		/** @param {string} rpc */
		call: async (rpc, stream = false) => {
			const id = 'call-' + ++next;
			socket.send(JSON.stringify({ rpc, id, args: [], ...(stream ? { stream } : {}) }));
			const answer = () => frames.map((frame) => JSON.parse(frame)).find((frame) => frame.topic === '__rpc' && frame.event === id)?.data;
			await expect.poll(answer, { timeout: 15_000 }).toBeDefined();
			const { ok, data, code } = answer();
			return ok ? data?.data ?? data : code;
		},
		/** @param {number} id */
		publish: (id) => fetch(`${origin}/pub?id=${id}`, { signal: AbortSignal.timeout(15_000) }).then((answer) => answer.status),
		page: () => fetch(origin, { signal: AbortSignal.timeout(15_000) }).then((answer) => answer.status),
		load: () => fetch(origin + '/load', { signal: AbortSignal.timeout(45_000) }).then(async (answer) => [answer.status, await answer.text()]),
		/** @returns {number[]} */
		created: () => frames.map((frame) => JSON.parse(frame)).filter((frame) => frame.topic === 'members' && frame.event === 'created').map((frame) => frame.data.id)
	};
	try {
		await use(app).catch((error) => { throw new Error(log.slice(-6000), { cause: error }); });
		expect(frames.join('\n')).not.toContain('SECRET');
		expect(log).not.toMatch(/registration\.failed|publish\.deferred\.failed/);
	} finally {
		socket?.close();
		child.kill('SIGKILL');
		await ended;
	}
}

/** @param {any} app */
async function works(app) {
	expect(await app.call('members/list', true)).toEqual([{ id: 1 }]);
	expect(await app.call('other/ping')).toBe('pong');
	expect(await app.publish(9)).toBe(200);
	await expect.poll(() => app.created().includes(9)).toBe(true);
}

/** @param {() => string} root @param {string[]} orders */
function check(root, orders) {
	it.each(orders)('%s, with a call and a publish while init runs', async (order) => {
		await withServer(root(), order, 'build', async (app) => {
			await app.connect();
			const isEarly = !app.log().includes('INIT DONE');
			const [status, list] = await Promise.all([app.publish(3), app.call('members/list', true)]);
			expect([status, list]).toEqual([200, [{ id: 1 }]]);
			expect(isEarly || order === 'in hooks.server').toBe(true);
			// Both waited for the file and went out in the order they were published.
			if (isEarly && order !== 'in hooks.server') await expect.poll(() => app.created().filter((id) => id === 2 || id === 3)).toEqual([3, 2]);
			await works(app);
		});
	}, 60_000);

	it.each(orders)('%s, with nothing before init has ended', async (order) => {
		await withServer(root(), order, 'build', async (app) => {
			await expect.poll(app.log, { timeout: 15_000 }).toContain('INIT DONE');
			await app.connect();
			await works(app);
		});
	}, 60_000);

	it.each(orders)('%s, in vite dev', async (order) => {
		await withServer(root(), order, 'dev', async (app) => {
			await app.connect();
			// A tab that was still open calls before it asks for a page.
			const early = app.call('members/list', true);
			await new Promise((done) => setTimeout(done, 300));
			expect(await app.page()).toBe(200);
			expect(await early).toEqual([{ id: 1 }]);
			await works(app);
		});
	}, 60_000);
}

describe('own setup', () => {
	withApp({
		'src/hooks.ws.js': INIT,
		'src/routes/load/+server.js': `export async function GET({ platform }) {
	try {
		const { list } = await import('$live/members');
		const rows = await list.load(platform);
		return Response.json(rows);
	} catch (error) {
		return new Response(error.code, { status: 503 });
	}
}`
	}, (root) => {
		check(root, Object.keys(ORDERS));

		it('longer than calls wait: they are refused, and the server lives on', async () => {
			await withServer(root(), 'slow', 'build', async (app) => {
				await app.connect();
				expect(await app.publish(3)).toBe(200);
				const load = app.load();
				await new Promise((done) => setTimeout(done, 31_000));
				expect(await load).toEqual([503, 'UNAVAILABLE']);
				expect([await app.call('other/ping'), await app.call('members/list', true)]).toEqual(['OVERLOADED', 'OVERLOADED']);
				expect(app.log()).not.toContain('INIT DONE');
				await expect.poll(() => app.created().filter((id) => id === 2 || id === 3), { timeout: 15_000 }).toEqual([3, 2]);
				expect(await app.load()).toEqual([200, '[{"id":1}]']);
				await works(app);
			});
		}, 90_000);
	});
});

describe('own setup that takes long, with middleware and no stream policy', () => {
	withApp({
		'src/hooks.ws.js': INIT,
		// A helper around the function could hide a stream policy.
		'src/live/other.js': "import { live } from 'svelte-realtime/server';\nexport const ping = live.public(async () => 'pong');\n",
		'src/live/members.js': `import { live } from 'svelte-realtime/server';
const rows = globalThis.db.rows;
live.middleware(async (ctx, next) => { rows(); return next(); });
export const list = live.stream('members', async () => rows().map(({ id }) => ({ id })), { public: true });
`
	}, (root) => {
		it('refuses calls until init has ended, and answers them then', async () => {
			await withServer(root(), 'slow without rows', 'build', async (app) => {
				await app.connect();
				await new Promise((done) => setTimeout(done, 31_000));
				expect([await app.call('other/ping'), await app.call('members/list', true)]).toEqual(['OVERLOADED', 'OVERLOADED']);
				expect(app.log()).not.toContain('INIT DONE');
				await expect.poll(app.log, { timeout: 15_000 }).toContain('INIT DONE');
				expect([await app.call('other/ping'), await app.call('members/list', true)]).toEqual(['pong', [{ id: 1 }]]);
			});
		}, 90_000);
	});
});

describe('a page that imports the stream', () => {
	withApp({
		'src/hooks.ws.js': INIT,
		'src/hooks.server.js': "import './prepare.js';\n" + APP['src/hooks.server.js'],
		'src/prepare.js': `if (process.env.ORDER === 'imported by hooks.server') { ${RUN} }\n`,
		// SvelteKit runs the modules of a page during the build as well.
		'src/live/members.js': "import { building } from '$app/environment';\n" + APP['src/live/members.js'].replace('= globalThis', '= building ? null : globalThis'),
		'src/routes/+page.server.js': "import { list } from '$live/members';\nexport const load = async ({ platform }) => ({ rows: await list.load(platform) });\n",
		'src/routes/+page.svelte': '<script>let { data } = $props();</script>{data.rows.length} rows'
	}, (root) => {
		it('runs the live file at once, and the error of the server names the page and the place that is early enough', async () => {
			const seen = [];
			await expect(withServer(root(), 'a page during init', 'build', async (app) => {
				await app.connect();
				seen.push(await app.page(), app.log().includes('INIT DONE'), await app.exitCode());
				throw new Error('The server has ended');
			})).rejects.toThrow(/src\/live\/members\.js did not load: .*rows[^]*prepare that in init of src\/hooks\.server[^]*a request for a page or an endpoint that imports the live file/);
			expect(seen).toEqual([500, false, 1]);
		}, 60_000);

		it.each([
			['in hooks.server', 'build'], ['in hooks.server', 'dev'], ['imported by hooks.server', 'build'], ['imported by hooks.server', 'dev']
		])('works from the first request on when src/hooks.server prepares what the file needs: %s, %s', async (order, mode) => {
			await withServer(root(), order, mode, async (app) => {
				await app.connect();
				expect(await app.page()).toBe(200);
				await works(app);
			});
		}, 60_000);
	});
});

describe('the hooks file that the guide for rooms prints', () => {
	const guide = readFileSync('docs/rooms.md', 'utf8').replaceAll('\r\n', '\n');
	const printed = guide.split('```js\n').map((block) => block.split('```')[0]).find((block) => block.includes('} = board.hooks;'));
	withApp({
		'src/hooks.ws.js': printed,
		'src/live/collab.js': "import { live } from 'svelte-realtime/server';\nexport const board = live.room({ topic: (ctx, id) => 'board:' + id, init: async () => [{ id: 1 }] });\n",
		'src/live/members.js': APP['src/live/members.js'].replace('const rows = globalThis.db.rows;', 'const rows = () => [{ id: 1, email: 1 }];')
	}, (root) => {
		it.each(['build', 'dev'])('%s', async (mode) => {
			await withServer(root(), 'none', mode, async (app) => {
				await app.connect();
				if (mode === 'dev') await app.page();
				expect(await app.call('members/list', true)).toEqual([{ id: 1 }]);
			});
		}, 60_000);
	});
});

describe('own setup in another file that hooks.ws passes on', () => {
	withApp({ 'src/boot.js': INIT, 'src/hooks.ws.js': "export { open, message, close, init, unsubscribe, shutdown } from './boot.js';\n" }, (root) => check(root, ['after realtime().init']));
});

describe('own setup after realtime().init that hooks.ws passes on with a star', () => {
	withApp({ 'src/boot.js': INIT, 'src/hooks.ws.js': "export * from './boot.js';\n" }, (root) => {
		it('says which file did not load, why, and what to write', async () => {
			await expect(withServer(root(), 'after realtime().init', 'build', async (app) => { await app.connect(); await app.call('members/list', true); }))
				.rejects.toThrow(/src\/live\/members\.js did not load: .*rows[\s\S]*write export \{ init \} from/);
		}, 60_000);
	});
});
