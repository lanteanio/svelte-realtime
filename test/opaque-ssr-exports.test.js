import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import realtime from '../src/vite.js';
import { removeFixture } from './process-fixtures.js';

let root;
afterEach(() => { if (root) removeFixture(root, '__opaque-ssr-', resolve('test')); root = undefined; });

async function app(files, name) {
	root = mkdtempSync(resolve('test/__opaque-ssr-'));
	for (const [file, text] of Object.entries(files)) {
		const path = join(root, 'src', file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
	writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server'; export const { init, open, message, close, unsubscribe, shutdown } = realtime();");
	writeFileSync(join(root, 'entry.js'), `import { ${name} } from '$live/unsafe'; export const selected = ${name};`);
	return build({ root, configFile: false, logLevel: 'silent', plugins: [realtime({ typedImports: false, devtools: false })], build: { ssr: join(root, 'entry.js'), target: 'esnext' } });
}

const HEAD = "import { live } from 'svelte-realtime/server';\n";
const endpoint = "live(async () => 'secret')";

it.each([
	['a factory result', { 'live/unsafe.js': HEAD + `const secured = fn => live(fn); export const fac = secured(async () => 'secret');` }, 'fac'],
	['a named re-export', { 'live/unsafe.js': "export { impl } from '../impl.js';", 'impl.js': HEAD + `export const impl = ${endpoint};` }, 'impl'],
	['a star re-export', { 'live/unsafe.js': "export * from '../impl.js';", 'impl.js': HEAD + `export const impl = ${endpoint};` }, 'impl'],
	['a destructured value', { 'live/unsafe.js': HEAD + `export const { part } = { part: ${endpoint} };` }, 'part'],
	['an object member', { 'live/unsafe.js': HEAD + `export const api = { get: ${endpoint} };` }, 'api'],
	['a factory in another file', { 'live/unsafe.js': "import { secured } from '../secured.js'; export const fac = secured(async () => 'secret');", 'secured.js': HEAD + 'export const secured = fn => live(fn);' }, 'fac'],
	['a factory from a namespace', { 'live/unsafe.js': "import * as tools from '../secured.js'; export const fac = tools.secured(async () => 'secret');", 'secured.js': "import * as rt from 'svelte-realtime/server'; export const secured = fn => rt.live(fn);" }, 'fac'],
	['a later assignment', { 'live/unsafe.js': HEAD + `const box = {}; box.get = ${endpoint}; export const api = box;` }, 'api'],
	['a call that is handed a live function', { 'live/unsafe.js': HEAD + `import { format } from 'node:util'; const inner = ${endpoint}; export const fac = format(inner);` }, 'fac'],
	['a value from a file that does not parse', { 'live/unsafe.js': "import { make } from '../broken.js'; export const fac = make();", 'broken.js': 'export const make = (' }, 'fac'],
	['a shadowed built-in', { 'live/unsafe.js': HEAD + `const Math = { max: () => ${endpoint} }; export const fac = Math.max();` }, 'fac']
])('names the unsafe export of %s during a real server build', async (_, files, name) => {
	await expect(app(files, name)).rejects.toThrow(new RegExp(`src/live/unsafe.*export '${name}' may be a live endpoint`));
});

it('keeps direct live exports and plain constants, helpers and cyclic re-exports available', async () => {
	await expect(app({
		'live/unsafe.js': HEAD + "export const direct = live(async () => 'secret'); export const LIMIT = Math.max(3, 7); export const helper = () => 'plain'; export const link = new URL('https://example.test/'); export const config = Object.freeze({ x: 1 }); export const { rows: MAX_ROWS } = { rows: 4 }; export * from '../plain.js';",
		'plain.js': "export * from './plain-cycle.js'; export const MAX = 3;",
		'plain-cycle.js': "export * from './plain.js'; export const MIN = 1;"
	}, 'direct')).resolves.toBeDefined();
});

it('builds cron jobs, effects and webhooks whose callbacks use live', async () => {
	await expect(app({
		'live/unsafe.js': HEAD + `
			import { purge } from '../purge.js';
			export const direct = live(async () => 'secret');
			export const nightly = live.cron('0 3 * * *', 'purge', async (ctx) => { await purge(ctx); return direct; });
			export const onOrder = live.effect(['orders'], async (event, data) => { await live.push({ userId: data.id }, 'x', {}); await purge(direct); });
			export const hook = live.webhook('news', { verify: ({ body }) => JSON.parse(body), transform: (event) => ({ event: 'created', data: purge(event) }) });
			export const mayRead = live.access.org({ from: (ctx) => direct && ctx.user.org });
		`,
		'purge.js': HEAD + "const inner = live(async () => 1); export const purge = async (x) => { await inner(x); };"
	}, 'direct')).resolves.toBeDefined();
});

it('builds a live file that exports what packages and helpers return', async () => {
	await expect(app({
		'live/unsafe.js': HEAD + `
			import { EventEmitter } from 'node:events';
			import { styleText, promisify } from 'node:util';
			import * as path from 'node:path';
			import { connect, label, once } from '../lib/db.js';
			import { left } from '../lib/left.js';
			import data from '../lib/data.json';
			export const direct = live(async () => db.rows());
			export const db = connect({ url: process.env.DATABASE_URL ?? 'memory' });
			export const { rows, close } = db;
			export const bus = new EventEmitter();
			export const Message = path.posix.join('a', 'b').concat(styleText('red', 'c'));
			export const wait = promisify(setTimeout);
			export const note = label\`live \${1}\`;
			export const ready = await once(() => 1);
			export const notify = label.bind(null, live.push);
			export const size = Object.keys(data).length;
			export let later;
			later = connect({});
			export const both = left(2);
			export default direct;
		`,
		'lib/db.js': "import { LiveError } from 'svelte-realtime/server'; export const connect = options => ({ options, rows: () => { if (!options) throw new LiveError('NO'); return []; }, close() {} }); export const label = (...parts) => parts.length; export const once = async fn => fn();",
		'lib/left.js': "import { right } from './right.js'; export const left = n => n > 0 ? right(n - 1) : 0;",
		'lib/right.js': "import { left } from './left.js'; export const right = n => n > 0 ? left(n - 1) : 1;",
		'lib/data.json': '{ "a": 1 }'
	}, 'Message')).resolves.toBeDefined();
});
