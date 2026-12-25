// An app tests its load functions, endpoints, hooks and components with
// vi.mock('$live/...'). Vitest runs that app here, with its own config.

import { afterAll, beforeAll, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { removeFixture, spawnSync } from './process-fixtures.js';

const IMPORT = "import { orders, createOrder } from '$live/orders';";
const APP = {
	'package.json': '{"type":"module"}',
	'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
export default {
	plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws(), realtime({ typedImports: false, devtools: false })],
	test: { include: ['test/**/*.test.js'], maxWorkers: 1 }
};
`,
	'src/hooks.ws.js': "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\n",
	'src/app.html': '<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>',
	'src/live/orders.js': `import { live } from 'svelte-realtime/server';
export const orders = live.stream('orders', async () => { throw new Error('REAL DATABASE'); }, { public: true });
export const createOrder = live.public(async () => { throw new Error('REAL DATABASE'); });
`,
	'src/live/shop.js': `${IMPORT}\nexport const viaLive = () => orders.load({});\n`,
	'src/routes/+page.server.js': `${IMPORT}\nexport const load = async ({ platform }) => ({ orders: await orders.load(platform) });\nexport const actions = { default: () => createOrder('x') };\n`,
	'src/routes/api/+server.js': `${IMPORT}\nexport const GET = async ({ platform }) => Response.json(await orders.load(platform));\n`,
	'src/hooks.server.js': `${IMPORT}\nexport const handle = async ({ event }) => Response.json(await orders.load(event.platform));\n`,
	'src/lib/server/list.js': `${IMPORT}\nexport const list = () => orders.load({});\n`,
	'src/lib/list.js': `${IMPORT}\nexport const list = () => orders.load({});\n`,
	'src/lib/Top.svelte': `<script>${IMPORT} createOrder('top');</script><p>top</p>`,
	'test/mock.test.js': `import { beforeEach, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
${IMPORT}
vi.mock('$live/orders', () => ({ orders: { load: vi.fn() }, createOrder: vi.fn() }));
const rows = [{ id: 7 }];
beforeEach(() => { orders.load.mockReset().mockResolvedValue(rows); createOrder.mockReset().mockResolvedValue('made'); });
it('load', async () => { expect(await (await import('../src/routes/+page.server.js')).load({})).toEqual({ orders: rows }); });
it('action', async () => { expect(await (await import('../src/routes/+page.server.js')).actions.default()).toBe('made'); });
it('endpoint', async () => { expect(await (await (await import('../src/routes/api/+server.js')).GET({})).json()).toEqual(rows); });
it('hook', async () => { expect(await (await (await import('../src/hooks.server.js')).handle({ event: {} })).json()).toEqual(rows); });
it('src/lib/server', async () => { expect(await (await import('../src/lib/server/list.js')).list()).toEqual(rows); });
it('src/lib', async () => { expect(await (await import('../src/lib/list.js')).list()).toEqual(rows); });
it('live file', async () => { expect(await (await import('../src/live/shop.js')).viaLive()).toEqual(rows); });
it('component', async () => { void render((await import('../src/lib/Top.svelte')).default).body; expect(createOrder).toHaveBeenCalledWith('top'); });
`,
	'test/spy.test.js': `import { expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
${IMPORT}
it('a spy on the import of the test', async () => {
	vi.spyOn(orders, 'load').mockResolvedValue([1, 2]);
	expect(await (await import('../src/routes/+page.server.js')).load({})).toEqual({ orders: [1, 2] });
});
it('a call that nobody mocked fails with the reason', async () => {
	const reason = /'orders\\/createOrder' was called on the server.*import the live file by its path/;
	await expect((await import('../src/routes/+page.server.js')).actions.default()).rejects.toThrow(reason);
	await expect(createOrder({}, 'x')).rejects.toThrow(reason);
});
it('a component that renders keeps its waiting state', async () => {
	expect(render((await import('../src/lib/Top.svelte')).default).body).toContain('<p>top</p>');
});
`
};

let root;
beforeAll(() => {
	root = mkdtempSync(resolve('test/__live-mocks-'));
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(resolve('.'), join(root, 'node_modules/svelte-realtime'), 'junction');
	for (const [name, text] of Object.entries(APP)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
});
afterAll(() => {
	unlinkSync(join(root, 'node_modules/svelte-realtime'));
	removeFixture(root, '__live-mocks-', resolve('test'));
});

it('a mock of $live/... reaches every file that imports it', () => {
	const run = spawnSync(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', '--outputFile=report.json'], {
		cwd: root, encoding: 'utf8', timeout: 90_000, env: { ...process.env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined, NODE_ENV: undefined }
	});
	const report = join(root, 'report.json');
	expect(existsSync(report), run.stdout + run.stderr).toBe(true);
	const tests = JSON.parse(readFileSync(report, 'utf8')).testResults.flatMap(file => file.assertionResults.length > 0 ? file.assertionResults : [{ title: file.name, status: 'failed', failureMessages: [file.message] }]);
	expect(tests.filter(test => test.status !== 'passed').map(test => [test.title, test.failureMessages[0]])).toEqual([]);
	expect(tests).toHaveLength(11);
	expect(run.status).toBe(0);
}, 120_000);
