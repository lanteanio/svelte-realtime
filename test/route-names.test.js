// A wrapper that a live module exports has the name of its route as soon as
// the module runs, not when a call first loads that route.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { build, createServer } from 'vite';
import realtime from '../src/vite.js';
import { _routeNames } from '../src/vite/route-names.js';
import { live, _nameRoutes, _resetIdempotencyStore, _resetRateLimits, setOperationalEventSink } from '../src/server.js';
import { _made } from '../src/server/stream-declaration.js';
import { createTestEnv } from '../src/testing.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
let root;
beforeEach(() => { root = mkdtempSync(join(packageRoot, '.route-names-')); mkdirSync(join(root, 'src/live/pay'), { recursive: true }); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const write = (file, text) => writeFileSync(join(root, file), text);

/** `shop` calls the wrappers of `orders` and of `lib/pay`, `ledger` one that two of its routes share. The store and the log live on globalThis. */
function app(version = 1) {
	write('src/hooks.ws.js', "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\nexport const upgrade = () => ({ id: 'u' });\n");
	write('src/live/orders.js', `
		import { live } from 'svelte-realtime/server';
		import { payment, nudge } from '../lib/pay.js';
		const log = globalThis.__routeNames;
		const run = async (_ctx, id) => { log.charged.push(id); return 'v${version}'; };
		const byId = { keyFrom: (_ctx, id) => id };
		export const charge = live.idempotent({ ...byId, store: log.store }, run);
		export const chargeSlowly = live.rateLimit({ points: 99, window: 1000 }, charge);
		export const pay = live.validated({ safeParse: data => ({ success: true, data }) }, payment);
		export const poke = live.validated({ safeParse: data => ({ success: true, data }) }, nudge);
		export const send = live.rateLimit({ points: 1, window: 60_000 }, () => 1);
		export const burst = live.rateLimit({ points: 9, window: 60_000 }, send);
		export const chargeHere = live.scoped(() => true, live.idempotent(byId, run));
	`);
	write('src/live/ledger.js', `
		import { live } from 'svelte-realtime/server';
		const log = globalThis.__routeNames;
		const run = async (_ctx, id) => { log.charged.push(id); return 'v${version}'; };
		const shared = live.idempotent({ keyFrom: (_ctx, id) => id, store: log.store }, run);
		const schema = { safeParse: data => ({ success: true, data }) };
		export const first = live.validated(schema, shared);
		export const second = live.validated(schema, shared);
		export const helper = live((ctx, id) => shared(ctx, id));
	`);
	write('src/live/board.js', `
		import { live } from 'svelte-realtime/server';
		const log = globalThis.__routeNames;
		const once = what => live.idempotent({ keyFrom: (_ctx, _room, id = 'none') => id, store: log.store }, async (_ctx, _room, id) => { log.charged.push(what + ' ' + id); return []; });
		const pay = once('action'), rows = once('init'), sum = live.idempotent({ keyFrom: () => 'sum', store: log.store }, async () => { log.charged.push('sum'); return 1; });
		export const board = live.room({ topic: (_ctx, room) => 'board:' + room, topicArgs: 1, init: rows, guard: async () => {}, actions: { pay } });
		export const total = live.derived(['orders'], sum);
		export const retry = live((ctx, room, id) => pay(ctx, room, id));
		export const read = live((ctx, room, id) => rows(ctx, room, id));
		export const count = live(ctx => sum(ctx));
	`);
	mkdirSync(join(root, 'src/lib'), { recursive: true });
	write('src/lib/pay.js', "import { live } from 'svelte-realtime/server';\nconst log = globalThis.__routeNames;\nexport const nudge = live.rateLimit({ points: 2, window: 60_000 }, () => 1);\nexport const payment = live.idempotent({ keyFrom: (_ctx, id) => id, store: log.store }, async (_ctx, id) => { log.charged.push('pay ' + id); return 1; });\n");
	write('src/live/shop.js', `
		import { live } from 'svelte-realtime/server';
		import { charge, chargeHere, send } from './orders.js';
		export const relay = live(ctx => send(ctx));
		import { payment, nudge } from '../lib/pay.js';
		export const remind = live(ctx => nudge(ctx));
		export const settle = live((ctx, id) => payment(ctx, id));
		export const checkout = live((ctx, id) => charge(ctx, id));
		export const again = live((ctx, id) => charge(ctx, id));
		export const local = live((ctx, id) => chargeHere(ctx, id));
	`);
}
const store = `(() => {
	const kept = new Map(), asked = [];
	return { kept, asked, acquire: async key => { asked.push(key); return kept.has(key) ? { acquired: false, result: kept.get(key) } : { acquired: true, commit: async value => { kept.set(key, value); }, abort: async () => {} }; } };
})()`;
const frame = (rpc, id, args) => new TextEncoder().encode(JSON.stringify({ rpc, id, args })).buffer;

it('keeps the results of a helper call on the dev server, also after a hot reload', async () => {
	app();
	const log = globalThis.__routeNames = { charged: [], store: (0, eval)(store) };
	const plugin = realtime({ typedImports: false, devtools: false });
	const server = await createServer({
		root, configFile: false, logLevel: 'silent', server: { host: '127.0.0.1', port: 0, watch: null, ws: false }, optimizeDeps: { noDiscovery: true },
		plugins: [{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {} } } }, plugin]
	});
	try {
		await server.listen();
		await (await fetch(server.resolvedUrls.local[0])).arrayBuffer();
		const hooks = await server.environments.ssr.runner.import('/src/hooks.ws.js');
		const ws = mockWs({ id: 'u' }), platform = mockContractPlatform();
		let calls = 0;
		const call = async (path, ...args) => {
			const id = 'c' + ++calls;
			hooks.message(ws, { platform, data: frame(path, id, args) });
			return vi.waitFor(() => { const reply = platform.sent.find(entry => entry.topic === '__rpc' && entry.event === id); expect(reply).toBeDefined(); return reply.data; });
		};
		await hooks.init({ platform });
		hooks.open(ws, { platform });
		for (const path of ['shop/checkout', 'shop/local', 'ledger/helper']) for (let i = 0; i < 2; i++) expect(await call(path, path)).toMatchObject({ ok: true, data: 'v1' });
		for (const path of ['orders/charge', 'orders/chargeHere', 'ledger/second', 'ledger/first']) expect(await call(path, 'direct')).toMatchObject({ ok: true });
		log.charged.length = 0;
		for (const path of ['shop/checkout', 'shop/local', 'ledger/helper']) expect(await call(path, path)).toMatchObject({ ok: true, data: 'v1' });
		expect(log.charged).toEqual([]);

		app(2);
		for (const name of ['orders', 'ledger', 'shop']) {
			const file = join(root, 'src/live', name + '.js');
			for (const module of server.environments.ssr.moduleGraph.getModulesByFile(file.replaceAll('\\', '/')) ?? []) server.environments.ssr.moduleGraph.invalidateModule(module);
		}
		await plugin.handleHotUpdate({ file: join(root, 'src/live/orders.js'), server });
		expect(await call('shop/checkout', 'shop/checkout')).toMatchObject({ ok: true, data: 'v1' });
		expect(await call('shop/checkout', 'new')).toMatchObject({ ok: true, data: 'v2' });
		expect(log.charged).toEqual(['new']);
		hooks.close(ws, { platform });
		await hooks.shutdown({ platform });
	} finally {
		await server.close();
		delete globalThis.__routeNames;
	}
}, 30000);

async function bundle() {
	app();
	write('entry.js', 'export {};');
	await build({
		root, configFile: false, logLevel: 'error', plugins: [realtime({ typedImports: false, devtools: false })],
		build: { ssr: true, rollupOptions: { input: { index: join(root, 'entry.js') } } }
	});
	write('worker.mjs', `
		const log = globalThis.__routeNames = { charged: [], store: ${store} };
		await import('./dist/__live-registry.js');
		const { message } = await import('svelte-realtime/server');
		const answered = new Map(), ws = { getUserData: () => ({ id: 'u' }), subscribe: () => true, unsubscribe: () => true, isSubscribed: () => false };
		const platform = { connections: 1, authorizeWireSubscribe: () => 'strict', publish: () => true, subscribers: () => 0, topic: () => ({}), send: (_ws, _topic, id, data) => { answered.get(id)?.(data); return 1; } };
		const frame = ${frame};
		const call = (path, ...args) => new Promise(done => { const id = 'c' + answered.size; answered.set(id, done); message(ws, { platform, data: frame(path, id, args) }); });
		const replies = [];
		for (const path of process.argv.slice(2)) replies.push((await call(...path.split(':'))).ok);
		console.log('RESULT ' + JSON.stringify({ replies, asked: log.store.asked, charged: log.charged }));
		process.exit(0);
	`);
}
const worker = (...calls) => JSON.parse(/RESULT (.*)/.exec(execFileSync(process.execPath, [join(root, 'worker.mjs'), ...calls], { encoding: 'utf8' }))[1]);
/** The route in a stored key. */
const short = key => key.replace(/^rpc2::([^:]*):.*$/, '$1');

it('uses one stored key in every worker of a built app, whatever each has loaded', async () => {
	await bundle();
	const cold = worker('shop/checkout:o1', 'orders/charge:x', 'shop/checkout:o1', 'ledger/helper:o2', 'shop/again:o1');
	const warm = worker('orders/charge:x', 'ledger/first:x', 'shop/checkout:o1', 'ledger/helper:o2');
	expect(cold.replies).toEqual([true, true, true, true, true]);
	expect(cold.charged).toEqual(['o1', 'x', 'o2']);
	expect(cold.asked[2]).toBe(cold.asked[0]);
	expect(warm.replies).toEqual([true, true, true, true]);
	expect(warm.asked.slice(2)).toEqual([cold.asked[0], cold.asked[3]]);
	expect(cold.asked.map(short)).toEqual(['orders/charge', 'orders/charge', 'orders/charge', 'ledger/second', 'orders/charge']);
	expect(warm.asked[1]).toContain('ledger/first');
}, 30000);

it('keeps one key for a wrapper from another folder that a live module exports, and never refuses its helper calls', async () => {
	await bundle();
	const calls = ['shop/settle:o1', 'orders/pay:x', 'shop/settle:o1', 'shop/settle:o2'];
	const cold = worker(...calls), warm = worker('orders/pay:x', ...calls.slice(2));
	expect(cold.replies).toEqual([true, true, true, true]);
	expect(cold.charged).toEqual(['pay o1', 'pay x', 'pay o2']);
	expect(warm.replies).toEqual([true, true, true]);
	expect(cold.asked.map(short)).toEqual(['shop/settle/', 'orders/pay', 'shop/settle/', 'shop/settle/']);
	expect(warm.asked.map(short)).toEqual(['orders/pay', 'shop/settle/', 'shop/settle/']);
}, 30000);

it('names the wrappers in the actions and the init of a room and in a derived stream', async () => {
	await bundle();
	const calls = ['board/retry:r:o1', 'board/board/__action/pay:r:o1', 'board/read:r:o2', 'board/count'];
	const { replies, charged, asked } = worker(...calls);
	expect(replies).toEqual([true, true, true, true]);
	expect(charged).toEqual(['action o1', 'init o2', 'sum']);
	expect(asked.map(short)).toEqual(['board/board/__action/pay', 'board/board/__action/pay', 'board/board/__data', 'board/total']);
	expect(worker(...calls.slice(0, 2).reverse()).charged).toEqual(['action o1']);
}, 30000);

it('keeps the budget of a limit that a handler elsewhere calls', async () => {
	await bundle();
	expect(worker('orders/poke:1', 'shop/remind', 'shop/remind', 'orders/poke:1').replies).toEqual([true, true, false, false]);
	// An exported limit with another limit around it goes by its own name.
	expect(worker('shop/relay', 'orders/send', 'orders/burst').replies).toEqual([true, false, true]);
}, 30000);

it('names in a test environment what the plugin named when it loaded the module', async () => {
	const S = { safeParse: data => ({ success: true, data }) };
	const once = run => live.idempotent({ keyFrom: (_ctx, id) => id }, run);
	for (const plugin of [true, false]) {
		let paid = 0, charged = 0;
		const payment = once(async () => ++paid), begun = _made.count, charge = once(async () => ++charged);
		const orders = { pay: live.validated(S, payment), take: live.validated(S, charge) };
		const shop = { settle: live((ctx, id) => payment(ctx, id)), checkout: live((ctx, id) => charge(ctx, id)) };
		if (plugin) globalThis[Symbol.for('svelte-realtime.name-routes')].name('orders', orders, begun);
		const events = [], env = createTestEnv();
		const restore = setOperationalEventSink(event => { events.push(event); });
		try {
			env.register('orders', orders);
			env.register('shop', shop);
			const client = env.connect({ id: 'u' });
			for (const path of ['shop/checkout', 'orders/take', 'shop/settle', 'orders/pay', 'shop/settle', 'orders/pay']) await client.call(path, 'o1');
			expect([charged, paid]).toEqual([1, plugin ? 2 : 1]);
			expect(events.filter(event => event.event === 'idempotency.name.missing').map(event => event.attributes)).toEqual(plugin ? [{ path: 'orders/pay', reason: 'several-routes' }] : []);
		} finally { restore(); env.cleanup(); _resetIdempotencyStore(); }
	}
});

it('names the wrappers of a room in a test environment', async () => {
	let runs = 0;
	const pay = live.idempotent({ keyFrom: (_ctx, _room, id) => id }, async () => ++runs), env = createTestEnv();
	try {
		env.register('pay', {
			board: live.room({ topic: (_ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [], guard: async () => {}, actions: { pay } }),
			retry: live((ctx, room, id) => pay(ctx, room, id))
		});
		const client = env.connect({ id: 'u' });
		for (const path of ['pay/retry', 'pay/board/__action/pay', 'pay/retry']) expect(await client.call(path, 'r', 'o1')).toBe(1);
	} finally { env.cleanup(); _resetIdempotencyStore(); }
});

it('does not report a wrapper that another test environment has used without its owner', async () => {
	const charge = live.idempotent({ keyFrom: (_ctx, id) => id }, async () => 1), schema = { safeParse: data => ({ success: true, data }) };
	const shop = { checkout: live((ctx, id) => charge(ctx, id)) }, late = { settle: live((ctx, id) => charge(ctx, id)) };
	const events = [], restore = setOperationalEventSink(event => { events.push(event.event); });
	try {
		for (const [modules, path] of [[{ shop }, 'shop/checkout'], [{ shop, orders: { charge } }, 'orders/charge'], [{ orders: { pay: live.validated(schema, charge) } }, 'orders/pay'], [{ late }, 'late/settle']]) {
			const env = createTestEnv();
			try {
				for (const name in modules) env.register(name, modules[name]);
				expect(await env.connect({ id: 'u' }).call(path, 'o1')).toBe(1);
			} finally { env.cleanup(); _resetIdempotencyStore(); }
		}
		expect(events).not.toContain('idempotency.name.missing');
	} finally { restore(); }
});

it('knows a module by the first load of its exports and a route by whether it is still there', async () => {
	const hook = globalThis[Symbol.for('svelte-realtime.name-routes')], once = run => live.idempotent({ keyFrom: (_ctx, id) => id }, run);
	const payment = once(async () => 1), begun = _made.count;
	let runs = 0;
	const charge = once(async () => ++runs), orders = { charge, pay: live.validated({ safeParse: data => ({ success: true, data }) }, payment) };
	const shop = { checkout: live((ctx, id) => charge(ctx, id)), settle: live((ctx, id) => payment(ctx, id)) };
	hook.name('orders', orders, begun);
	// Another module hands the same export on.
	hook.name('all', { charge }, hook.begin());
	const events = [], restore = setOperationalEventSink(event => { events.push(event.event); });
	try {
		for (const [modules, paths] of [[{ shop }, ['shop/settle']], [{ orders }, ['orders/pay']], [{ bills: orders, shop }, ['shop/checkout', 'bills/charge']]]) {
			const env = createTestEnv();
			try {
				for (const name in modules) env.register(name, modules[name]);
				for (const path of paths) expect(await env.connect({ id: 'u' }).call(path, 'o1')).toBe(1);
			} finally { env.cleanup(); _resetIdempotencyStore(); }
		}
		expect(events).not.toContain('idempotency.name.missing');
	} finally { restore(); }
});

it('leaves an export that is frozen to its own route', async () => {
	const frozen = Object.freeze(live(async () => 1)), charge = live.idempotent({ keyFrom: () => 'k' }, async () => 2);
	_nameRoutes('odd', { frozen, charge }, _made.at.get(charge) - 1);
	expect(charge.__idempotencyPath).toBe('odd/charge');
});

it('names the routes in each test environment anew', async () => {
	let charged = 0;
	const charge = live.idempotent({ keyFrom: (_ctx, id) => id }, async () => ++charged), checkout = live((ctx, id) => charge(ctx, id));
	for (const modules of [{ shop: { checkout } }, { orders: { charge }, shop: { checkout } }, { bills: { charge: live.validated({ safeParse: data => ({ success: true, data }) }, charge) }, shop: { checkout } }]) {
		const env = createTestEnv();
		try {
			charged = 0;
			for (const name in modules) env.register(name, modules[name]);
			const client = env.connect({ id: 'u' });
			for (let i = 0; i < 2; i++) expect(await client.call('shop/checkout', 'o1')).toBe(1);
			const direct = Object.keys(modules).find(name => name !== 'shop');
			if (direct) expect(await client.call(direct + '/charge', 'o1')).toBe(1);
		} finally { env.cleanup(); _resetIdempotencyStore(); }
	}
});

it('keeps the names of an export and of another declaration of it apart', () => {
	const charge = live.idempotent({ keyFrom: (_ctx, id) => id }, async () => 1), send = live.rateLimit({ points: 1, window: 60_000 }, charge);
	_nameRoutes('orders', { charge, send });
	const begun = _made.count, pay = live(charge), post = live(send);
	expect([pay.__routePath, pay.__idempotencyPath, post.__routePath, post.__rateLimitPath]).toEqual([undefined, undefined, undefined, undefined]);
	_nameRoutes('shop', { pay, post }, begun);
	expect([pay.__routePath, pay.__idempotencyPath, post.__routePath, post.__rateLimitPath]).toEqual(['shop/pay', 'shop/pay', 'shop/post', 'shop/post']);
	expect([charge.__routePath, charge.__idempotencyPath, send.__routePath, send.__rateLimitPath]).toEqual(['orders/charge', 'orders/charge', 'orders/send', 'orders/send']);
});

it('keeps the budget of an exported limit apart from the limit around it', async () => {
	const env = createTestEnv();
	try {
		const send = live.rateLimit({ points: 1, window: 60_000 }, async () => 'ok');
		env.register('chat', { send, burst: live.rateLimit({ points: 9, window: 60_000 }, send), relay: live(ctx => send(ctx)), copy: live(send) });
		const client = env.connect({ id: 'u' });
		for (const name of ['send', 'burst', 'copy']) expect(await client.call('chat/' + name)).toBe('ok');
		await expect(client.call('chat/relay')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	} finally { env.cleanup(); _resetRateLimits(); }
});

it('names the exports of a live module and nothing else', () => {
	app();
	const liveDir = join(root, 'src/live');
	const one = 'export const charge = live(() => 1);';
	const names = (file, code = readFileSync(join(liveDir, file.split('?')[0]), 'utf8'), dir = liveDir) => _routeNames(code, resolve(liveDir, file).replaceAll('\\', '/'), dir, 'src/live')?.[1] ?? '';
	expect(names('shop.js')).toContain('("shop", { relay, remind, settle, checkout, again, local }, ');
	write('src/live/pay/card.ts', "import { live } from 'svelte-realtime/server';\n// export const gone = live(() => 1);\nexport const charge = live.idempotent({}, () => 1);\nexport const nightly = live.cron('* * * * *', () => {});\n");
	expect(names('pay/card.ts?v=1')).toContain('("pay/card", { charge }, ');
	// Vite names the modules of a linked folder by their real path.
	const link = join(root, 'linked');
	symlinkSync(liveDir, link, 'junction');
	expect(names('pay/card.ts', one, link)).toContain('("pay/card", { charge }, ');
	unlinkSync(link);
	// The code of an older load names the exports that it has.
	expect(names('shop.js', one)).toContain('("shop", { charge }, ');
	expect(names('types.ts', 'export interface A {}\n')).toBe('');
	expect(names('game.js', 'export const game = live.multiplayer({});\nexport const nightly = live.cron("* * * * *", () => {});\n')).toContain('("game", { game }, ');
	// An export list can give a name that the module itself does not have.
	expect(names('shop.js', 'const inner = live(() => 1), job = live.cron("* * * * *", () => {});\nexport { inner as outer, job };\n')).toContain('("shop", { outer: inner }, ');
	for (const file of ['list.shared.js', '../hooks.ws.js', '../live.js']) expect(names(file, one)).toBe('');
});

it('keeps the guard on store calls in a live module', () => {
	write('src/live/feed.js', "import { live } from 'svelte-realtime/server';\nexport const list = live.stream((ctx) => 'list:' + ctx.user.id, () => []);\n");
	write('src/live/page.js', "import { live } from 'svelte-realtime/server';\nimport { list } from '$live/feed';\nexport const get = live(() => list('a'));\n");
	const plugin = realtime({ typedImports: false, devtools: false });
	plugin.configResolved({ root, build: { ssr: true }, command: 'build' });
	const file = join(root, 'src/live/page.js').replaceAll('\\', '/'), code = readFileSync(file, 'utf8');
	const client = plugin.transform(code, file, { ssr: false }), server = plugin.transform(code, file, { ssr: true });
	expect(client.code).not.toBe(code);
	expect(server.code).toContain(client.code);
	expect(server.map).toEqual(client.map);
	expect(server.code).toContain('?.name("page", { get }, __liveBegun)');
	expect(server.code.split('\n').length).toBe(client.code.split('\n').length + 2);
});
