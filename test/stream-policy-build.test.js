import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import realtimePlugin from '../src/vite.js';
import { _generateRegistry } from '../src/vite/codegen-registry.js';

const run = promisify(execFile);
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** @param {Record<string, string>} files */
function project(files) {
	const root = mkdtempSync(join(process.cwd(), '.stream-policy-'));
	roots.push(root);
	const dir = join(root, 'src/live');
	mkdirSync(dir, { recursive: true });
	for (const [name, body] of Object.entries(files)) {
		const file = join(dir, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "import { live } from 'svelte-realtime/server';\n" + body);
	}
	return { root, dir };
}

describe('which live modules a build loads at startup', () => {
	/** @param {Record<string, string>} files */
	const policies = (files, development = false) => {
		const code = _generateRegistry(project(files).dir, 'src/live', null, development);
		expect(code).not.toContain('import * as');
		return Object.fromEntries(Array.from(code.matchAll(/__registerStreamPolicy\(\(\) => import\("[^"]+\/(\w+)\.js"\), (\w+), "src\/live\/\w+\.js"(?:, "[^"]+")?\);/g), ([, name, required]) => [name, required === 'true']));
	};
	const SECRET = "live.stream('a', () => [], { piiRedact: true })", REPLAY = "live.stream('b', () => [], { replay: true })", CHANNEL = "live.channel('c')";
	it.each([
		['piiRedact and a channel', [SECRET, CHANNEL], true], ['piiRedact and replay', [SECRET, REPLAY], true], ['replay and a channel', [REPLAY, CHANNEL], false]
	])('%s in one file, in both orders', (_name, declarations, required) => {
		for (const list of [declarations, declarations.toReversed()]) {
			expect(policies({ 'both.js': list.map((text, i) => `export const s${i} = ${text};`).join('\n') })).toEqual({ both: required });
		}
	});

	it.each([
		['a factory export', "const make = () => live.stream('private', () => [], { piiRedact: true }); export const policy = make();"],
		['a computed policy key', "const key = 'pii' + 'Redact'; const make = () => live.stream('private', () => [], { [key]: true }); export const policy = make();"],
		['an import alias', "import { live as l } from 'svelte-realtime/server'; const make = () => l.stream('private', () => [], { piiRedact: true }); export const policy = make();"],
		['a TypeScript cast', "const make = () => (live as any).stream('private', () => [], { piiRedact: true }); export const policy = make();"],
		['a nested local alias', "const make = () => { const rt = live; return rt.stream('private', () => [], { piiRedact: true }); }; export const policy = make();"],
		['a local named export', "const secret = live.stream('private', () => [], { piiRedact: true }); export { secret as policy };"],
		['an exported alias', "const secret = live.stream('private', () => [], { piiRedact: true }); export const policy = secret;"],
		['an exported alias chain', "const secret = live.stream('private', () => [], { piiRedact: true }); const alias = secret; export const policy = alias;"],
		['a destructured export', "const { policy } = { policy: live.stream('private', () => [], { piiRedact: true }) }; export { policy };"],
		['an object member export', "const box = { policy: live.stream('private', () => [], { piiRedact: true }) }; export const policy = box.policy;"],
		['a re-export', "export { policy } from '../policy-source.js';"]
	])('loads a policy from %s before the first publish', (form, source) => {
		const files = { 'policy.js': source };
		if (form === 'a re-export') files['../policy-source.js'] = "export const policy = live.stream('private', () => [], { piiRedact: true });";
		expect(policies(files)).toEqual({ policy: true });
	});
	it('loads a policy from an imported local factory', () => {
		expect(policies({
			'policy.js': "import { make } from '../policy-source.js'; export const policy = make();",
			'../policy-source.js': "export const make = () => live.stream('private', () => [], { piiRedact: true });"
		})).toEqual({ policy: true });
	});
	it('loads a policy from a factory imported through $lib', () => {
		expect(policies({
			'policy.js': "import { make } from '$lib/policy'; export const policy = make();",
			'../lib/policy.js': "export const make = () => live.stream('private', () => [], { piiRedact: true });"
		})).toEqual({ policy: true });
	});
	it('loads a policy from a factory imported through a configured alias', () => {
		expect(policies({
			'policy.js': "import { make } from '@/policy'; export const policy = make();"
		})).toEqual({ policy: true });
	});
	it('names a discarded policy in an imported helper', () => {
		expect(() => policies({
			'policy.js': "export { value } from '../helper.js';",
			'../helper.js': "live.stream('private', () => [], { piiRedact: true }); export const value = 7;"
		})).toThrow(/src\/helper\.js.*piiRedact.*export/i);
	});
	it('does not mistake a shadowing helper parameter for a stream policy', () => {
		expect(policies({ 'helper.js': "const helper = (live) => live.stream('x', () => [], { piiRedact: true }); export const value = 1;" })).toEqual({});
	});
	it.each([
		"live.stream('private', () => [], { piiRedact: true });",
		"const hidden = live.stream('private', () => [], { piiRedact: true });",
		"live['stream']('private', () => [], { piiRedact: true });",
		"live.public(live.stream('private', () => [], { piiRedact: true }));",
		"const hidden = live.public(live.stream('private', () => [], { piiRedact: true }));",
		"const hidden = { policy: live.stream('private', () => [], { piiRedact: true }) };",
		"const hidden = [live.stream('private', () => [], { piiRedact: true })];",
		"const secret = live.stream('private', () => [], { piiRedact: true }); export const helper = (secret) => secret;",
		"const secret = live.stream('private', () => [], { piiRedact: true }); export const helper = () => { for (const secret of []) return secret; };",
		"const secret = live.stream('private', () => [], { piiRedact: true }); export const Helper = class { method(secret) { return secret; } };",
		"if (true) { live.stream('private', () => [], { piiRedact: true }); }",
		"const hidden = (live.stream('private', () => [], { piiRedact: true }) as any);"
	])('names an unexported policy that the build would discard: %s', (source) => {
		expect(() => policies({ 'hidden.js': source })).toThrow(/src\/live\/hidden\.js.*piiRedact.*export/i);
	});
	it('does not take a package import for a stream policy', () => {
		expect(policies({
			'schema.js': "import { z } from 'zod'; import pg from '@scope/pg'; import { env } from '$env/dynamic/private'; import { query } from '../db.js'; export const Message = z.object({}); export const pool = pg(env.URL); export const rows = query('x');",
			'../db.js': "import { Pool } from 'pg'; import { readFileSync } from 'node:fs'; const pool = new Pool(); export const query = text => pool.query(text, readFileSync);"
		})).toEqual({});
	});
	it.each([
		['a transform', '{ transform: row => row }', 'a stream with a transform'],
		['options from elsewhere', 'globalThis.options', 'a stream with options the build cannot read']
	])('says what the build would discard: %s', (_name, options, named) => {
		expect(() => policies({ 'hidden.js': `live.stream('private', () => [], ${options});` })).toThrow(`src/live/hidden.js declares ${named} without a direct export`);
	});
	it('keeps a plain re-export and a policy mention in a comment lazy', () => {
		const files = {
			'helper.js': "export { value } from '../helper-source.js';",
			'../helper-source.js': 'export const value = 7;',
			'comment.js': "// piiRedact belongs to the stream option, not this helper\nexport const value = 7;"
		};
		expect(policies(files)).toEqual({});
		expect(policies(files, true)).toEqual({});
	});

	const PLAIN = "export const plain = live.stream('plain', () => []);";
	const NAMED = "export const other = live.channel((ctx, id) => 'other:' + id);";
	const ROOM = "export const board = live.room({ topic: (ctx, id) => 'room:' + id, init: () => [] });";

	it.each([
		['piiRedact on a string topic', "live.stream('a', () => [], { piiRedact: true })", { policy: true }],
		['replay on a string topic', "live.stream('a', () => [], { replay: true })", { policy: false }],
		['replay switched off', "live.stream('a', () => [], { replay: false })", {}],
		['piiRedact on a topic function', "live.stream((ctx, id) => 'a:' + id, () => [], { piiRedact: true })", { policy: true, named: false, room: false, plain: false }],
		['replay on a topic function', "live.stream((ctx, id) => 'a:' + id, () => [], { replay: true })", { policy: false, named: false, room: false, plain: false }],
		['piiRedact behind a breaker', "live.breaker({ breaker: {} }, live.stream('a', () => [], { piiRedact: true }))", { policy: true }],
		['a stream from elsewhere behind a breaker', "live.breaker({ breaker: {} }, globalThis.shared)", { policy: true, named: false, room: false, plain: false }],
		['transform on a string topic', "live.stream('a', () => [], { transform: row => row })", { policy: true }],
		['options that cannot be read', "live.stream('a', () => [], { ...globalThis.shared })", { policy: true }],
		['no policy', "live.stream((ctx, id) => 'a:' + id, () => [])", {}]
	])('%s', (_name, declaration, expected) => {
		expect(policies({ 'policy.js': `export const policy = ${declaration};`, 'plain.js': PLAIN, 'named.js': NAMED, 'room.js': ROOM, 'rpc.js': 'export const ping = live(() => 1);' })).toEqual(expected);
	});
});

const RUNNER = `
	import assert from 'node:assert/strict';
	import { createTestServer } from 'svelte-adapter-uws/testing';
	import { createReplay } from 'svelte-adapter-uws/plugins/replay';
	import './dist/__live-registry.js';
	import { publish, realtime, setCronPlatform, _activateDerived } from './dist/index.js';
	const row = { id: 1, email: 'NEVER-SEND' };
	const replay = createReplay({ size: 32 });
`;

/** @param {Record<string, string>} files @param {string} body */
async function runBuilt(files, body, mode = 'production') {
	const { root } = project(files);
	writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server'; export const { init, open, message, close, unsubscribe } = realtime();");
	writeFileSync(join(root, 'entry.js'), "export { publish, realtime, setCronPlatform, _activateDerived } from 'svelte-realtime/server';");
	await build({
		root, configFile: false, logLevel: 'error', resolve: { alias: { $lib: join(root, 'src/lib'), '@': join(root, 'src/custom') } }, plugins: [realtimePlugin({ typedImports: false, devtools: false })],
		build: { ssr: true, rollupOptions: { input: { index: join(root, 'entry.js') } } }
	});
	writeFileSync(join(root, 'run.mjs'), RUNNER + body);
	return run(process.execPath, [join(root, 'run.mjs')], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: mode } });
}

describe('a built server nobody has called yet', () => {
	it('redacts the first publish from opaque and unexported stream declarations', async () => {
		const options = "{ replay: true, piiRedact: { fields: { email: 'omit' } } }";
		const stream = topic => `live.stream('${topic}', () => [], ${options})`;
		const topics = ['plain', 'aliased', 'export-alias', 'alias-chain', 'factory', 'imported', 'lib-imported', 'custom-imported', 'computed', 'import-alias', 'cast', 'nested', 'destructured', 'member', 'reexport'];
		await runBuilt({
			'plain.js': `export const policy = ${stream('plain')};`,
			'aliased.js': `const secret = ${stream('aliased')}; export { secret as policy };`,
			'export-alias.js': `const secret = ${stream('export-alias')}; export const policy = secret;`,
			'alias-chain.js': `const secret = ${stream('alias-chain')}; const alias = secret; export const policy = alias;`,
			'factory.js': `const make = () => ${stream('factory')}; export const policy = make();`,
			'imported.js': "import { make } from '../imported-source.js'; export const policy = make();",
			'../imported-source.js': `export const make = () => ${stream('imported')};`,
			'lib-imported.js': "import { make } from '$lib/policy'; export const policy = make();",
			'../lib/policy.js': `export const make = () => ${stream('lib-imported')};`,
			'custom-imported.js': "import { make } from '@/policy'; export const policy = make();",
			'../custom/policy.js': `export const make = () => ${stream('custom-imported')};`,
			'computed.js': `const key = 'pii' + 'Redact'; const make = () => live.stream('computed', () => [], { replay: true, [key]: { fields: { email: 'omit' } } }); export const policy = make();`,
			'import-alias.js': `import { live as l } from 'svelte-realtime/server'; const make = () => l.stream('import-alias', () => [], ${options}); export const policy = make();`,
			'cast.ts': `const make = () => (live as any).stream('cast', () => [], ${options}); export const policy = make();`,
			'nested.js': `const make = () => { const rt = live; return rt.stream('nested', () => [], ${options}); }; export const policy = make();`,
			'destructured.js': `const { policy } = { policy: ${stream('destructured')} }; export { policy };`,
			'member.js': `const box = { policy: ${stream('member')} }; export const policy = box.policy;`,
			'reexport.js': "export { policy } from '../policy-source.js';",
			'../policy-source.js': `export const policy = ${stream('reexport')};`
		}, `
			const { platform } = await createTestServer({});
			platform.replay = replay;
			await realtime().init({ platform });
			const topics = ${JSON.stringify(topics)};
			const actual = [];
			for (const topic of topics) {
				publish(topic, 'created', row);
				actual.push((await replay.since(topic, 0)).map(entry => entry.data));
			}
			assert.deepEqual(actual, topics.map(() => [{ id: 1 }]));
			process.exit(0);
		`);
	}, 60000);

	it.each([
		['hidden.js', "live.stream('hidden', () => [], { piiRedact: true });"],
		['hidden.js', "live['stream']('hidden', () => [], { piiRedact: true });"],
		['hidden.js', "live.public(live.stream('hidden', () => [], { piiRedact: true }));"],
		['hidden.js', "const hidden = { policy: live.stream('hidden', () => [], { piiRedact: true }) };"],
		['hidden.js', "const hidden = [live.stream('hidden', () => [], { piiRedact: true })];"],
		['hidden.js', "const secret = live.stream('hidden', () => [], { piiRedact: true }); export const helper = (secret) => secret;"],
		['hidden.js', "const secret = live.stream('hidden', () => [], { piiRedact: true }); export const helper = () => { for (const secret of []) return secret; };"],
		['hidden.js', "const secret = live.stream('hidden', () => [], { piiRedact: true }); export const Helper = class { method(secret) { return secret; } };"],
		['hidden.js', "if (true) { live.stream('hidden', () => [], { piiRedact: true }); }"],
		['hidden.ts', "const hidden = (live.stream('hidden', () => [], { piiRedact: true }) as any);"]
	])('stops a built app with an unexported redaction policy: %s %s', async (name, source) => {
		await expect(runBuilt({ [name]: source }, 'process.exit(0);')).rejects.toThrow(/src\/live\/hidden\.[jt]s.*piiRedact.*export/i);
	}, 60000);

	it('names a discarded policy in a configured alias target', async () => {
		await expect(runBuilt({
			'policy.js': "import { value } from '@/helper'; export const plain = value;",
			'../custom/helper.js': "live.stream('private', () => [], { piiRedact: true }); export const value = 1;"
		}, 'process.exit(0);')).rejects.toThrow(/src\/custom\/helper\.js.*piiRedact.*export/i);
	}, 60000);

	it('redacts and stores the first publish, with modules that read what the server init sets', async () => {
		await runBuilt({
			'fixed.js': "export const fixed = live.stream('fixed', () => [], { replay: true, piiRedact: { fields: { email: 'omit' } } });",
			'named.js': `
				if (globalThis.REGION === undefined) throw new Error('Loaded before the server init');
				const region = globalThis.REGION;
				const check = id => { if (!/^[0-9]+$/.test(id)) throw new TypeError('Not an id'); return id; };
				export const named = live.stream((ctx, id) => region + ':' + check(id), () => [], { replay: true, piiRedact: { fields: { email: 'omit' } } });`,
			'typing.js': "export const typing = live.channel((ctx, id) => 'eu:' + id + ':typing');"
		}, `
			const hooks = realtime();
			const topics = ['fixed', 'eu:7', 'eu:7:typing'], frames = [];
			const joined = Promise.withResolvers();
			const server = await createTestServer({ handler: {
				...hooks,
				async init(ctx) {
					ctx.platform.replay = replay;
					globalThis.REGION = 'eu';
					setCronPlatform(ctx.platform);
					assert.throws(() => publish('fixed', 'created', row), { code: 'UNAVAILABLE' });
					await hooks.init(ctx);
				},
				async open(ws, ctx) {
					await hooks.open(ws, ctx);
					for (const topic of topics) await ctx.platform.subscribe(ws, topic);
					joined.resolve();
				}
			} });
			const socket = new WebSocket(server.wsUrl);
			socket.onmessage = ({ data }) => { const frame = JSON.parse(data); if (frame.event === 'created') frames.push([frame.topic, frame.data]); };
			await joined.promise;
			for (const topic of topics) publish(topic, 'created', row);
			for (let i = 0; i < 100 && frames.length < 3; i++) await new Promise(r => setTimeout(r, 20));
			assert.deepEqual(frames, [['fixed', { id: 1 }], ['eu:7', { id: 1 }], ['eu:7:typing', row]]);
			for (const topic of ['fixed', 'eu:7']) assert.deepEqual((await replay.since(topic, 0)).map(entry => entry.data), [{ id: 1 }]);
			socket.close();
			await server.close();
			process.exit(0);
		`);
	}, 60000);

	it('treats a wrapped stream like the bare declaration', async () => {
		const wraps = {
			bare: 'STREAM', public: 'live.public(STREAM)', scoped: 'live.scoped(() => true, STREAM)', gated: 'live.gate(() => true, STREAM)',
			piped: 'pipe(STREAM, pipe.limit(10))', old: "live.deprecate(STREAM, { use: 'newer' })"
		};
		const files = {};
		for (const [name, wrap] of Object.entries(wraps)) {
			const options = "{ replay: true, piiRedact: { fields: { email: 'omit' } } }";
			files[name + '.js'] = "import { pipe } from 'svelte-realtime/server';\n" +
				`export const text = ${wrap.replace('STREAM', `live.stream('${name}', () => [], ${options})`)};\n` +
				`export const named = ${wrap.replace('STREAM', `live.stream((ctx, id) => '${name}:' + id, () => [], ${options})`)};`;
		}
		await runBuilt(files, `
			const { platform } = await createTestServer({});
			platform.replay = replay;
			await realtime().init({ platform });
			for (const name of ${JSON.stringify(Object.keys(wraps))}) for (const topic of [name, name + ':7']) {
				publish(topic, 'created', row);
				assert.deepEqual((await replay.since(topic, 0)).map(entry => entry.data), [{ id: 1 }], topic);
			}
			process.exit(0);
		`);
	}, 60000);

	it('loads without realtime(), and refuses every kind of publish until then', async () => {
		const files = { 'fixed.js': "export const fixed = live.stream('fixed', () => [], { replay: true, piiRedact: { fields: { email: 'omit' } } });" };
		// The build keeps the package external, so these are the modules it runs.
		const refused = `
			const { _throttlePublish, _debouncePublish } = await import('../src/server/publish-helpers.js');
			const { _resolveAllLazy } = await import('../src/server/lazy.js');
			const { platform } = await createTestServer({});
			platform.replay = replay;
			assert.throws(() => _throttlePublish(platform, 'fixed', 'created', row, 5), { code: 'UNAVAILABLE' });
			assert.throws(() => _debouncePublish(platform, 'fixed', 'created', row, 5), { code: 'UNAVAILABLE' });
		`;
		const done = `
			publish('fixed', 'created', row);
			assert.deepEqual((await replay.since('fixed', 0)).map(entry => entry.data), [{ id: 1 }]);
			process.exit(0);
		`;
		await runBuilt(files, refused + "const ready = setCronPlatform(platform); assert.ok(ready instanceof Promise); await ready; assert.equal(setCronPlatform(platform), undefined);" + done);
		await runBuilt(files, "const { platform } = await createTestServer({}); platform.replay = replay; _activateDerived(platform); await new Promise(r => setTimeout(r, 200)); setCronPlatform(platform);" + done);
		await runBuilt(files, refused + "await _resolveAllLazy(); setCronPlatform(platform);" + done);
	}, 90000);

	it('lets a webhook wait for the modules', async () => {
		await runBuilt({
			'fixed.js': "await new Promise(r => setTimeout(r, 50));\nexport const fixed = live.stream('fixed', () => [], { replay: true, piiRedact: { fields: { email: 'omit' } } });"
		}, `
			const { live } = await import('svelte-realtime/server');
			const { platform } = await createTestServer({});
			platform.replay = replay;
			const hook = live.webhook('fixed', { verify: ({ body }) => JSON.parse(body), transform: data => ({ event: 'created', data }) });
			assert.deepEqual(await hook.handle({ body: JSON.stringify(row), headers: {}, platform }), { status: 200, body: 'OK' });
			assert.deepEqual((await replay.since('fixed', 0)).map(entry => entry.data), [{ id: 1 }]);
			process.exit(0);
		`);
	}, 60000);

	it('names the modules that never finish loading, and waits only for those that may redact', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			vi.resetModules();
			const { _queuePolicy, _loadPolicies, _resolveAllLazy } = await import('../src/server/lazy.js');
			const timers = vi.getTimerCount();
			let finish;
			_queuePolicy(async () => 'fine.js', true);
			_queuePolicy(() => new Promise(resolve => { finish = resolve; 'stuck.js'; }), true);
			const loading = _loadPolicies();
			await vi.advanceTimersByTimeAsync(9000);
			expect(warn).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2000);
			expect(warn).toHaveBeenCalledOnce();
			expect(warn.mock.calls[0][0]).toContain('stuck.js');
			expect(warn.mock.calls[0][0]).not.toContain('fine.js');
			await _resolveAllLazy();
			const { live } = await import('../src/server.js');
			const hook = live.webhook('fixed', { verify: ({ body }) => JSON.parse(body), transform: data => ({ event: 'created', data }) });
			await expect(hook.handle({ body: '{}', headers: {}, platform: { publish: () => true } })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
			finish();
			await loading;
			_queuePolicy(async () => {}, true);
			await _loadPolicies();
			expect(vi.getTimerCount()).toBe(timers);
			_queuePolicy(async () => 'fine.js', true);
			_queuePolicy(() => new Promise(() => 'optional.js'), false);
			const rest = _loadPolicies();
			await vi.advanceTimersByTimeAsync(11000);
			await rest;
			expect(warn).toHaveBeenCalledTimes(2);
			expect(warn.mock.calls[1][0]).toContain('Going on without');
			expect(warn.mock.calls[1][0]).toContain('optional.js');
			expect(_loadPolicies()).toBeNull();
		} finally {
			vi.useRealTimers();
			vi.resetModules();
			warn.mockRestore();
		}
	});

	it('tries a module that failed again, and refuses a webhook meanwhile', async () => {
		vi.resetModules();
		const { _queuePolicy, _loadPolicies, _isLazyResolved, _resolveAllLazy } = await import('../src/server/lazy.js');
		const { live } = await import('../src/server.js');
		vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await _resolveAllLazy();
			expect(_isLazyResolved()).toBe(true);
			let broken = true;
			const load = vi.fn(async () => { if (broken) throw new Error('Broken'); });
			_queuePolicy(load, true);
			expect(_isLazyResolved()).toBe(false);
			await expect(_loadPolicies()).rejects.toThrow('Broken');
			const hook = live.webhook('fixed', { verify: ({ body }) => JSON.parse(body), transform: data => ({ event: 'created', data }) });
			const request = { body: '{}', headers: {}, platform: { publish: () => true } };
			await expect(hook.handle(request)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
			broken = false;
			await expect(hook.handle(request)).resolves.toEqual({ status: 200, body: 'OK' });
			expect(_loadPolicies()).toBeNull();
		} finally { vi.restoreAllMocks(); vi.resetModules(); }
	});

	it.each([
		['string topic', "live.stream('gallery', () => [], { scope: 'shared', replay: true })", true],
		['topic function', "live.stream((ctx, id) => 'gallery:' + id, () => [], { scope: 'shared', replay: true })", true],
		['derived stream beside another stream', "live.derived(['source'], () => 1, { topic: 'gallery', scope: 'shared', replay: true }); export const notes = live.stream('notes', () => [], { replay: true })", true],
		['aggregate beside another stream', "live.aggregate('source', { n: { init: () => 0, reduce: n => n + 1 } }, { topic: 'gallery', scope: 'shared', replay: true, forget: 'retain' }); export const notes = live.stream('notes', () => [], { replay: true })", true],
		['room with an owner', "live.room({ scope: 'shared', topic: (ctx, id) => 'stage:' + id, init: () => [], presence: ctx => ({ id: ctx.user.id }), owner: true })", false],
		['tenant stream', "live.stream('notes', () => [], { replay: true })", false]
	])('does not start with shared replay on a store that erases by plain user id: %s', async (_name, declaration, refused) => {
		const { stdout } = await runBuilt({ 'g.js': 'export const g = ' + declaration + ';' }, `
			replay.purgeUser = async () => 0;
			const hooks = realtime({ tenant: user => user?.tenant ?? null });
			const started = createTestServer({ handler: { ...hooks, async init(ctx) { ctx.platform.replay = replay; await hooks.init(ctx); } } });
			console.log(await started.then(() => 'started', error => error.code));
			process.exit(0);
		`);
		expect(stdout.trim().split('\n').at(-1)).toBe(refused ? 'VALIDATION' : 'started');
	}, 30_000);

	it('refuses such a store at every start, also without NODE_ENV', async () => {
		const { stdout } = await runBuilt({ 'g.js': "export const g = live.stream('gallery', () => [], { scope: 'shared', replay: true });" }, `
			replay.purgeUser = async () => 0;
			const outcomes = [], authorizeDelivery = () => true;
			let installed = 0;
			const attempt = async (platform) => {
				const hooks = realtime({ tenant: user => user?.tenant ?? null, authorizeDelivery });
				try { await hooks.init({ platform }); outcomes.push('started'); } catch (error) { outcomes.push(error.code ?? error.message); }
			};
			const server = await createTestServer({ handler: { async init({ platform }) {
				platform.authorizeDelivery = () => { installed++; };
				platform.replay = replay;
				await attempt(platform);
				await attempt(platform);
				replay.sharedParticipantKeys = true;
				await attempt(platform);
				replay.sharedParticipantKeys = false;
				await attempt(platform);
			} } });
			// The adapter forgets the delivery policy of a start that failed.
			console.log(outcomes.join(), installed);
			process.exit(0);
		`, '');
		expect(stdout.trim().split('\n').at(-1)).toBe('VALIDATION,VALIDATION,started,VALIDATION 3');
	}, 30_000);

	it('does not start without a module that redacts, and starts without one that only replays', async () => {
		const files = {
			'broken.js': "throw new Error('Broken module');\nexport const broken = live.stream('broken', () => [], { OPTION: true });",
			'fine.js': "export const fine = live.stream('fine', () => [], { replay: true });"
		};
		const init = `
			const { platform } = await createTestServer({});
			platform.replay = replay;
			const hooks = realtime();
			const outcome = await Promise.resolve(hooks.init({ platform })).then(() => 'started', error => error.message.split('\\n')[0]);
			let sent;
			for (let i = 0; i < 3; i++) {
				try { publish('fine', 'created', row); sent = true; } catch (error) { sent = error.code; }
				await new Promise(r => setTimeout(r, 20));
			}
			console.log(JSON.stringify([outcome, sent]));
			process.exit(0);
		`;
		const outcome = async option => {
			const { stdout, stderr } = await runBuilt({ ...files, 'broken.js': files['broken.js'].replace('OPTION', option) }, init);
			expect((stdout + stderr).match(/event=lazy\.registration\.failed/g)).toHaveLength(1);
			return JSON.parse(stdout.trim().split('\n').at(-1));
		};
		expect(await outcome('piiRedact')).toEqual(['[svelte-realtime] src/live/broken.js did not load: Broken module', 'UNAVAILABLE']);
		expect(await outcome('replay')).toEqual(['started', true]);
	}, 60000);
});
