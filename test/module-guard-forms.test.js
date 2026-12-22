import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build, createServer } from 'vite';
import realtime from '../src/vite.js';
import { _loadRegistryDirect } from '../src/vite/hmr.js';
import { createTestEnv } from '../src/testing.js';
import { __directCall, guard, live, LiveError } from '../src/server.js';

const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
const imports = "import { guard, live } from 'svelte-realtime/server';\n";
const handlers = `
export const call = live(() => 'secret');
export const feed = live.stream(import.meta.url + ':feed', () => ['secret']);
export const bin = live.binary(() => 'secret');
export const up = live.upload(async (ctx) => { for await (const _ of ctx.stream); return 'secret'; });
`;

// Every module exports the same guard, written in another form.
const guarded = {
	'literal.js': 'import { check } from "../guards.js"; export const _guard = guard(check);',
	'imported.js': 'import { adminOnly } from "../guards.js"; export const _guard = adminOnly;',
	'reexported.js': 'export { adminOnly as _guard } from "../guards.js";',
	'starred.js': 'export * from "../star.js";',
	'listed.js': 'import { check } from "../guards.js"; const _guard = guard(check); export { _guard };',
	'annotated.ts': 'import { check } from "../guards.js"; type Guard = (ctx: any) => void; export const _guard: Guard = guard(check);',
	'helper.js': 'import { requireRole } from "../guards.js"; export const _guard = requireRole("admin");',
	'arrow.js': 'import { check } from "../guards.js"; export const _guard = (ctx) => check(ctx);',
	'declared.js': 'import { check } from "../guards.js"; export function _guard(ctx) { check(ctx); }',
	'asynchronous.js': 'import { check } from "../guards.js"; export async function _guard(ctx) { check(ctx); }',
	'boolean.js': 'export const _guard = guard((ctx) => ctx.user?.role === "admin");',
	'mutable.js': 'import { check } from "../guards.js"; export let _guard = guard(check);',
	'second.js': 'import { check } from "../guards.js"; const g = guard; export const unused = 1, _guard = g(check);',
	'nested/deep.js': 'export { adminOnly as _guard } from "../../guards.js";',
	'quiet.js': 'export const _guard = guard((ctx) => ctx.user?.role === "admin");',
	// A projection makes the build read the module when the server starts.
	'projected.js': 'import { adminOnly } from "../guards.js"; export const _guard = adminOnly; export const shaped = live.stream("shaped", () => [], { transform: (row) => row });'
};
const broken = {
	'misspelled.js': 'import * as guards from "../guards.js"; export const _guard = guards[`adminOnyl`];',
	'object.js': 'export const _guard = { authenticated: true };',
	'pending.js': 'export const _guard = Promise.resolve(guard(() => {}));'
};
const open = {
	'open.js': '',
	'openprojected.js': 'export const shaped = live.stream("open:shaped", () => [], { transform: (row) => row });'
};
// The first call of quiet.js belongs to the test that watches the log.
const names = (group) => Object.keys(group).filter(file => file !== 'quiet.js').map(file => file.replace(/\.[jt]s$/, ''));

const LANES = ['call', 'batch', 'stream', 'binary', 'upload', 'load'];
const all = (value) => Object.fromEntries(LANES.map(lane => [lane, value]));

/** What each way into a module answers for one user. */
async function answers({ createTestEnv, __directCall }, module, user) {
	const env = createTestEnv();
	const settle = (promise) => promise.then(value => value, error => error.code);
	try {
		const client = env.connect(user ?? {});
		const batch = Promise.withResolvers();
		client.onMessage(({ event, data }) => { if (event === '__batch') batch.resolve(data.batch[0]); });
		client.sendRaw(new TextEncoder().encode(JSON.stringify({ batch: [{ rpc: module + '/call', id: 'b1', args: [] }] })).buffer);
		const stream = client.subscribe(module + '/feed');
		await vi.waitFor(() => expect(stream.value !== undefined || stream.error).toBeTruthy());
		const single = await batch.promise;
		return {
			call: await settle(client.call(module + '/call')),
			batch: single.ok ? single.data : single.code,
			stream: stream.error?.code ?? stream.value[0],
			binary: await settle(client.binary(module + '/bin', new Uint8Array([1]))),
			upload: await settle(client.upload(module + '/up', new Uint8Array([1]))),
			load: await settle(__directCall(module + '/call', [], env.platform, { user: user ?? null }))
		};
	} finally {
		env.cleanup();
	}
}

let root, logged;

beforeAll(() => {
	root = mkdtempSync(join(process.cwd(), '.guard-forms-'));
	mkdirSync(join(root, 'src/live/nested'), { recursive: true });
	writeFileSync(join(root, 'src/guards.js'), `import { guard, LiveError } from 'svelte-realtime/server';
export const check = (ctx) => { if (ctx.user?.role !== 'admin') throw new LiveError(ctx.user?.id ? 'FORBIDDEN' : 'UNAUTHENTICATED'); };
export const adminOnly = guard(check);
export const requireRole = () => guard(check);
`);
	writeFileSync(join(root, 'src/star.js'), 'export { adminOnly as _guard } from "./guards.js";\n');
	writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\n");
	writeFileSync(join(root, 'entry.js'), "export { createTestEnv } from 'svelte-realtime/testing';\nexport { __directCall, _prepareHmr } from 'svelte-realtime/server';\n");
	for (const [file, source] of Object.entries({ ...guarded, ...broken, ...open })) {
		writeFileSync(join(root, 'src/live', file), imports + source + handlers);
	}
	logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => {
	logged.mockRestore();
	rmSync(root, { recursive: true, force: true });
});

/** @param {() => any} runtime */
function answersAlike(runtime) {
	it.each(names(guarded))('%s refuses on every way in and admits an admin', async (module) => {
		expect(await answers(runtime(), module, null)).toEqual(all('UNAUTHENTICATED'));
		expect(await answers(runtime(), module, { id: 'm', role: 'member' })).toEqual(all('FORBIDDEN'));
		expect(await answers(runtime(), module, { id: 'a', role: 'admin' })).toEqual(all('secret'));
	});

	it.each(names(broken))('%s refuses everybody and one line names the module', async (module) => {
		logged.mockClear();
		expect(await answers(runtime(), module, null)).toEqual(all('UNAUTHENTICATED'));
		expect(await answers(runtime(), module, { id: 'a', role: 'admin' })).toEqual(all('FORBIDDEN'));
		const lines = logged.mock.calls.map(([line]) => String(line)).filter(line => line.includes('rpc.guard.not-a-function'));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('"module":' + JSON.stringify(module));
		expect(lines[0]).toContain('guard((ctx) =>');
	});

	it.each(names(open))('%s answers everybody', async (module) => {
		expect(await answers(runtime(), module, null)).toEqual(all('secret'));
	});

	it('stops .load() without a user where a guard exists', async () => {
		const { __directCall } = runtime();
		await expect(__directCall('imported/call', [], {})).rejects.toThrow(/has a guard but \.load\(\) was called without a user/);
		await expect(__directCall('literal/call', [], {})).rejects.toThrow(/has a guard but \.load\(\) was called without a user/);
		expect(await __directCall('open/call', [], {})).toBe('secret');
	});
}

describe('a production build', () => {
	let runtime, warnings;

	beforeAll(async () => {
		warnings = [];
		const mode = process.env.NODE_ENV;
		process.env.NODE_ENV = 'production';
		try {
			await build({
				root, configFile: false, logLevel: 'silent',
				plugins: [realtime({ typedImports: false, devtools: false })],
				build: { ssr: true, rollupOptions: {
					input: { index: join(root, 'entry.js') },
					onwarn: (warning) => { if (!warning.message.includes('adminOnyl')) warnings.push(warning.message); }
				} }
			});
			// Loaded by Node, so the bundle has a realtime of its own that starts in production.
			runtime = await nativeImport(pathToFileURL(join(root, 'dist/index.js')).href);
			await nativeImport(pathToFileURL(join(root, 'dist/__live-registry.js')).href);
		} finally {
			process.env.NODE_ENV = mode;
		}
	}, 60_000);

	answersAlike(() => runtime);

	it('logs nothing about a guard that returned false', async () => {
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(await answers(runtime, 'quiet', null)).toEqual(all('UNAUTHENTICATED'));
			expect(warned).not.toHaveBeenCalled();
		} finally {
			warned.mockRestore();
		}
	});

	it('bundles modules without a guard without a warning', () => {
		expect(warnings).toEqual([]);
	});
});

describe('vite dev', () => {
	let runtime, server;

	beforeAll(async () => {
		server = await createServer({
			root, configFile: false, logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0, watch: null },
			optimizeDeps: { noDiscovery: true },
			resolve: { alias: {
				'svelte-realtime/server': join(process.cwd(), 'src/server.js'),
				'svelte-realtime/testing': join(process.cwd(), 'src/testing.js')
			} },
			plugins: [realtime({ typedImports: false, devtools: false })]
		});
		await server.listen();
		await server.ssrLoadModule('/src/hooks.ws.js');
		runtime = await server.ssrLoadModule('/entry.js');
	}, 60_000);
	afterAll(() => server?.close());

	answersAlike(() => runtime);

	describe('without a generated registry', () => {
		beforeAll(async () => {
			runtime._prepareHmr();
			await _loadRegistryDirect(server, join(root, 'src/live'), 'src/live');
		});

		it.each(names(guarded))('%s refuses on every way in and admits an admin', async (module) => {
			expect(await answers(runtime, module, null)).toEqual(all('UNAUTHENTICATED'));
			expect(await answers(runtime, module, { id: 'a', role: 'admin' })).toEqual(all('secret'));
		});

		it.each(names(broken))('%s refuses everybody', async (module) => {
			expect(await answers(runtime, module, { id: 'a', role: 'admin' })).toEqual(all('FORBIDDEN'));
		});
	});
});

describe('createTestEnv', () => {
	const check = (ctx) => { if (ctx.user?.role !== 'admin') throw new LiveError(ctx.user?.id ? 'FORBIDDEN' : 'UNAUTHENTICATED'); };
	const exported = {
		literal: { _guard: guard(check) },
		imported: { _guard: guard(check) },
		arrow: { _guard: (ctx) => check(ctx) },
		declared: { async _guard(ctx) { check(ctx); } },
		misspelled: { _guard: undefined },
		object: { _guard: { authenticated: true } },
		pending: { _guard: Promise.resolve(guard(() => {})) },
		open: {}
	};
	/** An environment with the modules, whose own cleanup ends the test's. */
	const runtime = () => ({
		__directCall,
		createTestEnv: () => {
			const env = createTestEnv();
			for (const [module, extra] of Object.entries(exported)) {
				env.register(module, {
					...extra,
					call: live(() => 'secret'),
					feed: live.stream(module + ':feed', () => ['secret']),
					bin: live.binary(() => 'secret'),
					up: live.upload(async (ctx) => { for await (const _ of ctx.stream); return 'secret'; })
				});
			}
			return env;
		}
	});

	it.each(['literal', 'imported', 'arrow', 'declared'])('%s refuses on every way in and admits an admin', async (module) => {
		expect(await answers(runtime(), module, null)).toEqual(all('UNAUTHENTICATED'));
		expect(await answers(runtime(), module, { id: 'm', role: 'member' })).toEqual(all('FORBIDDEN'));
		expect(await answers(runtime(), module, { id: 'a', role: 'admin' })).toEqual(all('secret'));
	});

	it.each(['misspelled', 'object', 'pending'])('%s refuses everybody and one line names the module', async (module) => {
		logged.mockClear();
		expect(await answers(runtime(), module, { id: 'a', role: 'admin' })).toEqual(all('FORBIDDEN'));
		const lines = logged.mock.calls.map(([line]) => String(line)).filter(line => line.includes('rpc.guard.not-a-function') && line.includes('"module":' + JSON.stringify(module)));
		expect(lines).toHaveLength(1);
	});

	it('answers everybody without a guard', async () => {
		expect(await answers(runtime(), 'open', null)).toEqual(all('secret'));
	});
});
