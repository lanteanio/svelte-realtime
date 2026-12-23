// In development the console says where an unexpected error came from.
import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startChildServer } from './helpers/child-server.js';

const frame = (kind, rpc) => {
	const header = new TextEncoder().encode(JSON.stringify({ rpc, id: 'b1', args: [] }));
	const length = [header.length >> 8, header.length & 255, ...header];
	return new Uint8Array(kind === 'binary' ? [0, ...length] : [1, 3, 0, 0, 0, 7, 0, 0, 0, 0, ...length]);
};
const run = connection => connection({ rpc: 't/run', id: 'run' });
const register = source => `__register('t/run', ${source});`;
const publishes = register(`live(ctx => { ctx.publish('source', 'x', 1); })`);
const lazy = `const lazy = async () => brokenPlace(); lazy.__lazy = true;`;

it.each([
	['a call', 'rpc.execution.non-live-error', register('live(brokenPlace)'), run],
	['a stream', 'rpc.execution.non-live-error', register(`live.stream('feed', brokenPlace)`), connection => connection({ rpc: 't/run', id: 'run', stream: true })],
	['a binary call', 'rpc.binary.execution-failed', register('live.binary(brokenPlace)'), connection => connection.send(frame('binary', 't/run'))],
	['an upload', 'upload.execution.failed', register('live.upload(brokenPlace)'), connection => connection.send(frame('upload', 't/run'))],
	['a direct call with a fallback', 'direct-call.fallback.used', `__register('t/feed', live.stream('feed', brokenPlace));` + register(`live(ctx => rt.__directCall('t/feed', [], ctx.platform, { fallback: [] }))`), run],
	['a derived stream', 'reactive.derived.failed', `const sum = live.derived(['source'], brokenPlace); __register('t/sum', sum); rt.__registerDerived('t/sum', sum);` + publishes,
		async connection => { connection({ rpc: 't/sum', id: 'sum', stream: true }); await run(connection); }],
	['an effect', 'reactive.effect.failed', `rt.__registerEffect('t/audit', live.effect(['source'], brokenPlace));` + publishes, run, '"effect":"t/audit"'],
	['a cron job', 'cron.execution.failed', `rt.__registerCron('t/cron', live.cron('* * * * *', 'clock', brokenPlace));` + register('live(async ctx => { rt.setCronPlatform(ctx.platform); await rt._tickCron(); })'), run],
	['the leader function of the cron jobs', 'cron.leader.failed', `rt.configureCron({ leader: brokenPlace });` + register('live(() => rt._tickCron())'), run],
	['a module that a call loads', 'rpc.module.load-failed', lazy + register('lazy'), run],
	['a module that is loaded at the start', 'lazy.registration.failed', `rt.__registerEffect('jobs/cleanup', Object.assign(async () => brokenPlace(), { __lazy: true }));` + register('live(() => rt._tickCron())'), run, '"path":"jobs/cleanup"']
])('says where %s failed, in development only', async (_, event, source, drive, name = '') => {
	await Promise.all(['development', 'production'].map(async mode => {
		const server = await startChildServer(`
			const { live, __register } = rt;
			// The control character would move the cursor of the terminal.
			function brokenPlace() { throw Object.assign(new Error('off\\x1b[2Aline'), { row: 'personal data' }); }
			${source}
		`, mode);
		try {
			await drive(await server.connect());
			await vi.waitFor(() => expect(server.output()).toContain('event=' + event), 5000);
			await new Promise(resolve => setTimeout(resolve, 100));
			const lines = server.output().split(/\r?\n/);
			const at = lines.findIndex(line => line.includes('event=' + event));
			expect(lines[at]).toContain(name);
			if (mode === 'development') {
				expect(lines[at + 1]).toBe('[svelte-realtime] Error: off[2Aline');
				expect(lines[at + 2]).toMatch(/^ +at .*brokenPlace/);
			} else {
				expect(server.output()).not.toContain('brokenPlace');
			}
			expect(server.output()).not.toContain('personal data');
		} finally {
			await server.stop();
		}
	}));
}, 60_000);

it('prints no stack for an expected refusal, and keeps every line of a message apart from the log', async () => {
	const server = await startChildServer(`
		const { live, __register } = rt;
		const vm = await import('node:vm');
		__register('t/guest', live.stream('feed', () => { throw new rt.LiveError('UNAUTHENTICATED', 'sign in'); }));
		__register('t/lines', live(() => { throw new Error('first\\n[lantean/diagnostic event=forged]\\n  second'); }));
		__register('t/realm', live(() => vm.runInNewContext("throw new Error('from another realm')")));
		__register('t/run', live(ctx => rt.__directCall('t/guest', [], ctx.platform, { fallback: 'empty' })));
	`, 'development');
	try {
		const connection = await server.connect();
		expect((await run(connection)).data).toBe('empty');
		await connection({ rpc: 't/lines', id: 'lines' });
		await connection({ rpc: 't/realm', id: 'realm' });
		await vi.waitFor(() => expect(server.output()).toMatch(/Error: from another realm\r?\n +at /), 5000);
		expect(server.output()).toContain('event=direct-call.fallback.used');
		expect(server.output()).not.toContain('LiveError: sign in');
		expect(server.output()).toMatch(/\[svelte-realtime\] Error: first\n {4}\[lantean\/diagnostic event=forged\]\n {6}second\n +at /);
	} finally {
		await server.stop();
	}
}, 60_000);

it('gives a sink the same record in development as in production', async () => {
	const records = [];
	for (const mode of ['development', 'production']) {
		const server = await startChildServer(`
			const { live, __register } = rt;
			rt.setOperationalEventSink(({ event, attributes, message }) => console.log('RECORD ' + JSON.stringify({ event, message, attributes: { ...attributes, error: typeof attributes.error } })));
			rt.__registerEffect('jobs/cleanup', Object.assign(async () => { throw new Error('private'); }, { __lazy: true }));
			rt.__registerEffect('t/audit', live.effect(['source'], () => { throw new Error('private'); }));
			__register('t/run', live(ctx => { ctx.publish('source', 'x', 1); }));
		`, mode);
		try {
			await run(await server.connect());
			await vi.waitFor(() => expect(server.output().match(/RECORD .*(lazy.registration|effect).failed/g)).toHaveLength(2), 5000);
			records.push(server.output().match(/RECORD .*/g).sort());
		} finally {
			await server.stop();
		}
	}
	expect(records[0]).toEqual(records[1]);
	expect(records[0].join()).toContain('"path":"jobs/cleanup"');
	expect(records[0].join()).toContain('"effect":"t/audit"');
	expect(records[0].join()).not.toContain('private');
}, 60_000);

it('names the file and the line of the live function under vite dev, and a module that does not load once', async () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-dev-stack-'));
	const packageRoot = fileURLToPath(new URL('../', import.meta.url));
	const installed = join(root, 'node_modules/svelte-realtime');
	mkdirSync(join(root, 'src/live'), { recursive: true });
	mkdirSync(installed, { recursive: true });
	cpSync(join(packageRoot, 'src'), join(installed, 'src'), { recursive: true });
	cpSync(join(packageRoot, 'package.json'), join(installed, 'package.json'));
	symlinkSync(join(packageRoot, 'node_modules'), join(installed, 'node_modules'), 'junction');
	writeFileSync(join(root, 'src/hooks.ws.js'), "export { message, close, unsubscribe, __directCall as call, _tickCron as start } from 'svelte-realtime/server';\n");
	writeFileSync(join(root, 'src/live/misc.js'), `// realtime-allow-public
import { live } from 'svelte-realtime/server';

export const boom = live(() => {
	throw new Error('no such row');
});
`);
	writeFileSync(join(root, 'src/live/jobs.js'), `import { live } from 'svelte-realtime/server';

export const first = live.effect(['orders'], async () => {});
export const second = live.effect(['orders'], async () => {});
throw new Error('no connection');
`);
	// In a process of its own: the test runner replaces how a stack is written.
	writeFileSync(join(root, 'dev.mjs'), `
import { createServer } from ${JSON.stringify(pathToFileURL(join(packageRoot, 'node_modules/vite/dist/node/index.js')).href)};
import realtime from ${JSON.stringify(pathToFileURL(join(packageRoot, 'src/vite.js')).href)};
const server = await createServer({ root: ${JSON.stringify(root)}, configFile: false, logLevel: 'silent',
	server: { host: '127.0.0.1', port: 0, watch: null, ws: false, fs: { allow: ${JSON.stringify([root, packageRoot])} } },
	optimizeDeps: { noDiscovery: true },
	plugins: [{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {} } } }, realtime({ typedImports: false, devtools: false })]
});
await server.listen();
const hooks = await server.environments.ssr.runner.import('/src/hooks.ws.js');
await hooks.start();
console.error('CALL ' + JSON.stringify(await hooks.call('misc/boom', [], {}, { user: { id: 'a' }, fallback: null })));
await server.close();
process.exit(0);
`);
	try {
		const { stderr } = spawnSync(process.execPath, [join(root, 'dev.mjs')], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'development', NODE_OPTIONS: '' } });
		const output = stderr.replaceAll('\\', '/').replaceAll('\r', '');
		for (const name of ['first', 'second']) expect(output).toMatch(new RegExp('event=lazy\\.registration\\.failed.*"path":"jobs/' + name + '"'));
		expect(output.match(/^\[svelte-realtime\] Error: no connection\n +at .*src\/live\/jobs\.js:5:7/gm)).toHaveLength(1);
		expect(output).toContain('CALL null');
		expect(output).toMatch(/^\[svelte-realtime\] Error: no such row\n +at .*src\/live\/misc\.js:5:8/m);
	} finally {
		const dependencies = join(installed, 'node_modules');
		if (existsSync(dependencies)) unlinkSync(dependencies);
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
