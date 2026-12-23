// A live declaration counts in every usual way to export it: with a type, with
// type arguments, in parentheses and through an export list. A job that cannot
// be registered stops the build, because nothing else would ever miss it.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { build, createServer } from 'vite';
import svelteRealtime from '../src/vite.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';
import { _generatedClientImports } from '../src/vite/optimize-deps.js';
import { _codeCache, _fileCache, _warnedExports } from '../src/vite/source-cache.js';
import { mockContractPlatform } from './helpers/mock-platform.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
let root, liveDir;
beforeEach(() => {
	root = mkdtempSync(join(packageRoot, '.export-forms-'));
	liveDir = resolve(root, 'src/live');
	_fileCache.clear();
	_codeCache.clear();
	_warnedExports.clear();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
const write = (file, text) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };

const header = "import { live, pipe } from 'svelte-realtime/server';\ndeclare const breaker: any; declare const schema: any;\ntype Row = { id: string };\n";
/** What a page, the server and the types see of `src/live/<name>.ts`. */
function generate(body, name = 'mod') {
	write('src/live/' + name + '.ts', header + body + '\n');
	const plugin = svelteRealtime({ dir: 'src/live' });
	plugin.configResolved({ root, build: {} });
	const code = out => (typeof out === 'string' ? out : out.code).replaceAll(root.replaceAll('\\', '/'), '');
	const warnings = [], spy = vi.spyOn(console, 'warn').mockImplementation(text => { warnings.push(text); });
	try {
		const registry = code(plugin.load('\0live:__registry', { ssr: true })), stub = plugin.load('\0live:' + name, { ssr: false });
		const rest = { registry, ssr: code(plugin.load('\0live:' + name, { ssr: true })), types: _generateTypeDeclarations(liveDir, 'src/live'), warnings };
		// A stub that has to look at another file comes later.
		return typeof stub.then === 'function' ? stub.then(out => ({ ...rest, client: code(out) })) : { ...rest, client: code(stub) };
	} finally { spy.mockRestore(); }
}

const kinds = {
	'a call': 'live(async (ctx, id: string) => id, { timeout: 9000 })',
	'live.validated': 'live.validated(schema, async (ctx, input) => input)',
	'live.rateLimit': 'live.rateLimit({ points: 1, window: 1000 }, async (ctx, id: string) => id)',
	'live.binary': 'live.binary(async (ctx, bytes, name: string) => name, { maxSize: 10 })',
	'live.upload': 'live.upload(async (ctx, name: string) => name, { maxSize: 10 })',
	'a stream': "live.stream('feed', async () => [] as Row[], { merge: 'latest', max: 5 })",
	'a stream with a dynamic topic': "live.stream((ctx, room: string) => 'feed:' + room, async (ctx, room: string) => [] as Row[], { merge: 'crud', key: 'uuid', prepend: true, replay: true })",
	'a stream behind a gate': "live.gate(() => true, live.stream('feed', async () => [], { merge: 'set' }))",
	'live.channel': "live.channel((ctx, room: string) => 'typing:' + room, { merge: 'presence' })",
	'live.derived': "live.derived(['feed'], async () => 1)",
	'live.aggregate': "live.aggregate('orders', { count: { init: () => 0, reduce: n => n + 1 } }, { topic: 'stats', windows: { hour: '1h' } })",
	'live.flag': "live.flag('banner', false)",
	'live.room': "live.room({ topic: (ctx, id) => 'room:' + id, topicArgs: 1, init: async () => [], presence: ctx => ({ id: ctx.user.id }), actions: { rename: async (ctx, name: string) => name } })",
	'live.multiplayer': "live.multiplayer({ topic: (ctx, id) => 'game:' + id, topicArgs: 1, init: async () => [] })",
	'live.smooth': "live.smooth({ topic: 'arena', init: () => ({}), apply: s => s })",
	'live.map': "live.map({ topic: (ctx, id) => 'map:' + id })",
	'live.cron': "live.cron('* * * * *', 'tick', async () => 1)",
	'live.effect': "live.effect(['feed'], async () => {})",
	'live.webhooks.outbound': "live.webhooks.outbound(['feed'], { url: 'https://example.com' })",
	'live.webhook': 'live.webhook("in", { verify: () => true, transform: () => null })',
	'live.webhooks.inbound': 'live.webhooks.inbound("in", { verify: () => true, transform: () => null })'
};
/** The callee with type arguments. */
const typed = call => call.replace(/\(/, '<any>(');
const forms = {
	'with a type annotation': call => `export const item: ReturnType<typeof live.cron> = ${call};`,
	'with an annotation that has an arrow and a default': call => `export const item: (a: { b: string }) => Promise<void> = ${call};`,
	'with a type argument': call => `export const item = ${typed(call)};`,
	'in parentheses with as': call => `export const item = (${call}) as any;`,
	'with satisfies': call => `export const item = ${call} satisfies unknown;`,
	'through an export list': call => `const item = ${call};\nexport { item };`,
	'renamed by an export list': call => `const inner: any = (${call});\nexport { inner as item };`,
	'through a second name': call => `const inner = ${call};\nexport const item = inner;`,
	'as the second name of a line': call => `export const LIMIT = 5, item = ${call};`,
	'in a let that never changes': call => `export let item = ${call};`,
	'with a comment before the call': call => `export const /* old */ item = /* new */ ${call};`
};

describe.each(Object.entries(kinds))('%s', (kind, call) => {
	let plain;
	it.each(Object.entries(forms))('is the same %s', (_form, form) => {
		plain ??= generate(`export const item = ${call};`);
		_fileCache.clear();
		_codeCache.clear();
		const other = generate(form(call));
		expect({ registry: other.registry, client: other.client, ssr: other.ssr }).toEqual({ registry: plain.registry, client: plain.client, ssr: plain.ssr });
		expect(other.types).toBe(plain.types);
		const inbound = kind === 'live.webhook' || kind === 'live.webhooks.inbound';
		if (inbound) expect(plain.registry).not.toContain('mod/item');
		else expect(plain.registry).toContain('mod/item');
	});
});

it('leaves the text of plain declarations as it is and hides those in comments and strings', () => {
	const { registry, client } = generate(`// export const gone = live.cron('* * * * *', 'a', () => {});
/* const hidden = live.cron('* * * * *', 'b', () => {}); export { hidden }; */
const text = "export { quoted }; const quoted = live.effect(['a'], () => {});";
export const job = live.cron('* * * * *', 'c', () => {});
export const read = live(() => text);`);
	expect(registry.match(/__register\w*\("mod\/[^)]*/g).join('\n')).toMatch(/^__register\("mod\/read".*\n__registerCron\("mod\/job"[^\n]*$/);
	expect(client).not.toMatch(/gone|hidden|quoted|job/);
});

it('keeps a stream lazy when the call inside its gate has a type', () => {
	const stream = "live.stream('feed', async () => [], { merge: 'set' })";
	const { registry } = generate(`export const item = live.gate(() => true, ${stream});`);
	_fileCache.clear();
	_codeCache.clear();
	expect(generate(`export const item = live.gate(() => true, (${stream}) as any);`).registry).toBe(registry);
	expect(registry).toContain('__lazy');
});

it('reads an export list that stands before what it lists', () => {
	const { registry, client } = generate(`export { feed, job as nightly };
export const plain = live.public(live.stream('plain', async () => [], { merge: 'set' }));
const feed = live.gate(() => true, live.stream('feed', async () => [], { merge: 'latest' }));
const job = live.cron('* * * * *', 'tick', () => {});
export const last = (live(async () => 1));`);
	for (const path of ['feed', 'plain', 'last']) expect(registry).toContain('__register("mod/' + path + '"');
	expect(registry).toContain('__registerCron("mod/nightly"');
	expect(client.match(/export const \w+/g).sort()).toEqual(['export const feed', 'export const last', 'export const plain']);
	expect(client).toMatch(/feed.*latest/);
});

it('registers a job once, also when it has two names, and a handler under each', () => {
	const { registry } = generate(`const job = live.cron('* * * * *', 'tick', () => {});
const save = live(async () => 1);
export { job, job as again, save, save as store };
export const third = job;`);
	expect(registry.match(/__registerCron\(/g)).toHaveLength(1);
	expect(registry).toContain('__register("mod/save"');
	expect(registry).toContain('__register("mod/store"');
});

describe('a stream that is exported again', () => {
	const dynamic = "live.stream((ctx, room: string) => 'feed:' + room, async () => [], { merge: 'latest' })";
	it.each([
		['live.deprecate', "live.deprecate(feed, { use: 'feed' })", dynamic],
		['live.gate', 'live.gate(() => true, feed)', dynamic],
		['live.public', 'live.public(feed)', dynamic],
		['live.deprecate around a derived stream', "live.deprecate(feed, { use: 'feed' })", "live.derived(['orders'], async () => 1)"]
	])('stays a stream under both names: %s', (_label, second, first) => {
		const { registry, client, types } = generate(`export const feed = ${first};\nexport const other = ${second};`);
		const stub = name => new RegExp(`export const ${name} = __stream\\("mod/${name}", (.*)\\);`).exec(client)?.[1];
		expect(stub('feed')).toBeTruthy();
		expect(stub('other')).toBe(stub('feed'));
		for (const name of ['feed', 'other']) {
			expect(registry).toContain(`__register("mod/${name}"`);
			expect(types).toContain('export const ' + name + ':');
		}
	});

	it('has both names when a wrapped one is exported twice', () => {
		const { client } = generate(`const feed = live.gate(() => true, ${dynamic});\nexport const a = feed;\nexport { feed as b };`);
		expect(client.match(/__stream\("mod\/\w"/g)).toEqual(['__stream("mod/a"', '__stream("mod/b"']);
	});
});

it('gives a page no way to call a job through a second name', () => {
	for (const [job, kind] of [["live.cron('* * * * *', 'tick', () => {})", '__registerCron'], ["live.effect(['a'], () => {})", '__registerEffect'], ["live.webhooks.outbound(['a'], { url: 'https://example.com' })", '__registerWebhookOut']]) {
		_fileCache.clear();
		_codeCache.clear();
		const { registry, client, types } = generate(`export const nightly = ${job};
export const oldNightly = live.deprecate(nightly, { use: 'nightly' });
export const open = live.public(live.deprecate(nightly)), again = nightly;
export { nightly as daily };`);
		expect(registry.match(/__register\w*\("mod\/\w+"/g)).toEqual([kind + '("mod/nightly"']);
		for (const text of [client, types]) expect(text).not.toMatch(/nightly|open|again|daily/i);
	}
});

describe('live.public and live.deprecate around a value', () => {
	const head = `const save = live(async () => 1);
async function plain() {}
export const nightly = live.cron('* * * * *', 'tick', () => {});
const jobs = { nightly, 'the-save': save, deep: { save, old: live.deprecate(nightly) }, call: live(nightly), async own() {} }, list = [nightly, save], other = jobs;
const { read } = { read: save };
`;
	const both = async (value, more = '') => {
		const { registry, client } = await generate(`${more}${head}export const direct = live.deprecate(${value});
const inner = live.public(${value});
export { inner as listed };`);
		expect(registry.match(/__registerCron\([^,]*/g)).toEqual(['__registerCron("mod/nightly"']);
		return [registry.match(/__register\("mod\/\w+"/g)?.map(text => text.slice(16, -1)) ?? [], client.match(/export const \w+/g)?.map(text => text.slice(13)) ?? []];
	};

	it.each(['jobs.nightly', "jobs['nightly']", 'list[0]', '[nightly][0]', 'other.nightly', '(other as any).nightly', 'jobs.deep.old', 'jobs?.nightly', "jobs?.['nightly']", 'await nightly', '(await jobs).nightly'])('leaves out a job: %s', async (value) => {
		expect(await both(value)).toEqual([[], []]);
	});

	it.each(['jobs.deep.save', "jobs['the-save']", 'list[1]', 'other.deep.save', 'jobs.call', 'jobs.own', 'save', 'plain', 'async () => 1'])('keeps a handler next to a job: %s', async (value) => {
		const [registered, stubs] = await both(value);
		expect(registered.sort()).toEqual(['direct', 'listed']);
		expect(stubs.sort()).toEqual(['direct', 'listed']);
	});

	it.each(['list[Math.random() > 2 ? 1 : 0]', '(Math.random() > 2 ? save : nightly)', '{ ...jobs }.nightly', '(nightly || save)', 'list', '(0, nightly)', 'new Map([[1, nightly]])'])('stops when only running it tells which: %s', (value) => {
		expect(() => generate(`${head}export const direct = live.deprecate(${value});`)).toThrow("src/live/mod exports 'direct' with a live.deprecate() around a value that can be a live.cron(), so a page could run the job.");
	});

	// The plugin cannot see whether such a value is a job. A form that it did not read before stays unread.
	it.each(['imported', 'files.job', 'make()', '(Math.random() > 2 ? imported : save)'])('reads a value from elsewhere only in the plain form: %s', async (value) => {
		expect(await both(value, "import { imported } from '../jobs.js';\nimport * as files from '../jobs.js';\nconst make = () => imported;\n")).toEqual([['direct'], ['direct']]);
	});
});

it('leaves out a name that no stub can have, with a warning, and keeps the rest of the module', () => {
	const { registry, client, types, warnings } = generate(`export const list = live(async () => 1);
const inner = live(async () => 1), feed = live.stream('feed', async () => []);
export { inner as delete, inner as '1a', feed as new, inner as remove };`);
	expect(client.match(/export const \w+/g)).toEqual(['export const list', 'export const remove']);
	for (const text of [registry, client, types]) expect(text).not.toMatch(/\b(?:delete|1a|new)\b/);
	for (const name of ['delete', '1a', 'new']) expect(warnings.filter(text => text.includes(`src/live/mod: export '${name}' cannot be the name of a variable`))).toHaveLength(1);
});

describe('a job that cannot be registered', () => {
	const cron = "live.cron('* * * * *', 'tick', () => {})", effect = "live.effect(['a'], () => {})", hook = "live.webhooks.outbound(['a'], { url: 'https://example.com' })";
	it.each([
		['a default export', `export default ${cron};`, 'default', 'live.cron'],
		['a default export by name', `const job = ${effect};\nexport { job as default };`, 'default', 'live.effect'],
		['a choice', `const on = Math.random() > 2;\nexport const nightly = on ? ${cron} : null;`, 'nightly', 'live.cron'],
		['a condition', `export const nightly = process.env.JOBS && ${hook};`, 'nightly', 'live.webhooks.outbound'],
		['a list', `export const all = [${cron}, ${effect}];`, 'all', 'live.cron'],
		['an object', `const job = ${effect};\nexport const all = { job };`, 'all', 'live.effect'],
		['a variable with two values', `export let nightly = ${cron};\nif (process.env.X) nightly = null;`, 'nightly', 'live.cron'],
		['a variable with two values in a list', `let nightly = ${cron};\nif (process.env.X) nightly = null;\nexport { nightly };`, 'nightly', 'live.cron'],
		['a variable that gets it later', `export let nightly;\nnightly = ${cron};`, 'nightly', 'live.cron'],
		['a variable that gets it in a branch', `let nightly;\nif (process.env.X) nightly = ${effect};\nexport { nightly };`, 'nightly', 'live.effect'],
		['a variable that gets it instead of null', `export let nightly = null;\nif (process.env.X) nightly = ${cron};`, 'nightly', 'live.cron'],
		['a part of an object', `export const { nightly } = { nightly: ${hook} };`, 'nightly', 'live.webhooks.outbound'],
		['a part of a list', `const jobs = [${cron}];\nexport const [nightly] = jobs;`, 'nightly', 'live.cron'],
		['a part of an object with another name', `const all = { job: ${cron}, n: 2 };\nexport const { n } = all;`, 'n', 'live.cron'],
		['a default in a pattern', `export const { nightly = ${cron} } = {};`, 'nightly', 'live.cron'],
		['a name that no variable can have', `const inner = ${cron};\nexport { inner as delete };`, 'delete', 'live.cron'],
		['a call around it', `const mail = ${effect};\nexport const run = live(mail);`, 'run', 'live.effect'],
		['a list of variables with two values', `let nightly = ${cron};\nif (process.env.X) nightly = null;\nexport const all = [nightly];`, 'all', 'live.cron'],
		['another wrapper around it', `export const nightly = live.rateLimit({ points: 1, window: 1 }, ${cron});`, 'nightly', 'live.cron'],
		['a name that no path can have', `export const $nightly = ${cron};`, '$nightly', 'live.cron']
	])('stops the build: %s', (_label, body, name, callee) => {
		const run = () => generate(body);
		expect(run).toThrow(`src/live/mod exports '${name}' with a ${callee}() that cannot be registered`);
		// The name of the job itself, if the module gives it one that can be exported.
		const own = /const (job|inner|mail) =/.exec(body)?.[1] ?? (name.includes('$') || name === 'default' || name === 'n' ? 'nightly' : name);
		expect(run).toThrow(`export const ${own} = ${callee}(...)`);
	});

	it.each([
		['a handler that a page may call', `export const nightly = ${cron};\nexport const now = live(nightly);`],
		['a deprecated and public job', `export const nightly = live.deprecate(live.public(${cron}), { use: 'daily' });\nexport const mail = live.deprecate(${effect});\nexport const post = live.deprecate(${hook});`],
		['a list next to the job', `export const nightly = ${cron};\nexport const all = [nightly];`],
		['a job made in a function', `export const make = () => ${cron};\nexport const read = live(() => make());`],
		['what a function of the app returns', `const wrap = (job: any) => job;\nexport const nightly = wrap(${cron});`],
		['a job of another module', "export { nightly } from '../jobs.js';\nimport { other } from '../jobs.js';\nexport { other };"]
	])('does not stop it: %s', (_label, body) => {
		expect(() => generate(body)).not.toThrow();
	});
});

it('finds the packages of a document that has a type or stands in an export list', () => {
	write('src/live/a.ts', "import { live } from 'svelte-realtime/server';\nexport const doc: any = live.map({ topic: 'a' });\n");
	const found = () => _generatedClientImports(liveDir, 'src/live', undefined, { major: 5, minor: 40, version: '5.40.0' });
	expect(found()).toContain('svelte-realtime/doc');
	write('src/live/a.ts', "import { live } from 'svelte-realtime/server';\nconst doc = live.map({ topic: 'a' });\nexport { doc as notes };\n// changed\n");
	expect(found()).toContain('svelte-realtime/doc');
});

const jobs = `import { live } from 'svelte-realtime/server';
type Ctx = { publish: (topic: string, event: string, data: unknown) => void };
const count = (name: string) => { (globalThis as any).__ran[name] = ((globalThis as any).__ran[name] ?? 0) + 1; };
export const plainTick = live.cron('* * * * * *', 'plain', async () => count('plainTick'));
export const typedTick: ReturnType<typeof live.cron> = live.cron('* * * * * *', 'typed', async () => count('typedTick'));
const listTick = (live.cron('* * * * * *', 'list', async () => count('listTick'))) as any;
const oldTick = live.deprecate(live.cron('* * * * * *', 'old', async () => count('oldTick')), { use: 'plainTick' });
export const plainEffect = live.effect(['orders'], async () => count('plainEffect'));
export const typedEffect: ReturnType<typeof live.effect> = live.effect(['orders'], async () => count('typedEffect'));
export { listTick, oldTick };
export const order = live(async (ctx: Ctx) => { ctx.publish('orders', 'created', { id: 1 }); });
`;
const same = ran => {
	expect(ran.plainTick).toBeGreaterThanOrEqual(2);
	expect([ran.typedTick, ran.listTick, ran.oldTick]).toEqual([ran.plainTick, ran.plainTick, ran.plainTick]);
	expect(ran.plainEffect).toBe(3);
	expect(ran.typedEffect).toBe(3);
};
const hooksFile = "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\nexport const upgrade = () => ({ id: 'u' });\n";
/** Calls `jobs/order` three times and waits for the schedules. */
const drive = `async (hooks, platform) => {
	const answered = new Map(), ws = { getUserData: () => ({ id: 'u' }), subscribe: () => true, unsubscribe: () => true, isSubscribed: () => false };
	const { send } = platform;
	platform.send = (to, topic, id, data) => { answered.get(id)?.(data); return send.call(platform, to, topic, id, data); };
	await hooks.init({ platform });
	const call = id => new Promise(done => { answered.set(id, done); hooks.message(ws, { platform, data: new TextEncoder().encode(JSON.stringify({ rpc: 'jobs/order', id, args: [] })).buffer }); });
	for (const id of ['a', 'b', 'c']) { const reply = await call(id); if (!reply.ok) throw new Error(JSON.stringify(reply)); }
	const ran = globalThis.__ran, until = Date.now() + 15000;
	while (!(ran.plainTick >= 2) && Date.now() < until) await new Promise(done => setTimeout(done, 5));
	await new Promise(done => setTimeout(done, 200));
	const seen = { ...ran };
	await hooks.shutdown({ platform });
	return seen;
}`;

it('runs annotated, listed and deprecated jobs as often as plain ones on the built server', async () => {
	write('src/live/jobs.ts', jobs);
	write('src/hooks.ws.js', hooksFile);
	await build({
		root, configFile: false, logLevel: 'error', plugins: [svelteRealtime({ typedImports: false, devtools: false })],
		build: { ssr: true, rollupOptions: { input: { hooks: join(root, 'src/hooks.ws.js') } } }
	});
	write('worker.mjs', `globalThis.__ran = {};
await import('./dist/__live-registry.js');
const { mockContractPlatform } = await import(${JSON.stringify(new URL('./helpers/mock-platform.js', import.meta.url).href)});
console.log('RESULT ' + JSON.stringify(await (${drive})(await import('./dist/hooks.js'), mockContractPlatform())));
process.exit(0);
`);
	same(JSON.parse(/RESULT (.*)/.exec(execFileSync(process.execPath, [join(root, 'worker.mjs')], { encoding: 'utf8' }))[1]));
}, 60000);

it('runs them as often under vite dev', async () => {
	write('src/live/jobs.ts', jobs);
	write('src/hooks.ws.js', hooksFile);
	globalThis.__ran = {};
	const plugin = svelteRealtime({ typedImports: false, devtools: false });
	const server = await createServer({
		root, configFile: false, logLevel: 'silent', server: { host: '127.0.0.1', port: 0, watch: null, ws: false }, optimizeDeps: { noDiscovery: true },
		plugins: [{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {} } } }, plugin]
	});
	try {
		await server.listen();
		await (await fetch(server.resolvedUrls.local[0])).arrayBuffer();
		same(await (0, eval)(drive)(await server.environments.ssr.runner.import('/src/hooks.ws.js'), mockContractPlatform()));
		// A save with a job that cannot be registered says so and keeps the handlers.
		write('src/live/jobs.ts', jobs + "export const choice = Math.random() > 2 ? live.effect(['orders'], async () => {}) : null;\n");
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		await plugin.handleHotUpdate({ file: join(root, 'src/live/jobs.ts'), server });
		expect(errors.mock.calls.flat().join('\n')).toContain("src/live/jobs exports 'choice' with a live.effect() that cannot be registered");
	} finally {
		await server.close();
		delete globalThis.__ran;
	}
}, 60000);
