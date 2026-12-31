import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROCESS_TEST_TIMEOUT, removeFixture, spawnSync } from './process-fixtures.js';
import { SCAFFOLD_ADAPTER_SPEC, SCAFFOLD_REALTIME_SPEC, SCAFFOLD_UWS_SPEC, editManifest, nativeInstallSpec, withNativeResolution, withNodeModulesLinker } from '../src/cli-utils.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PREFIX = 'realtime-cli-native-';
const fixtures = [];

afterEach(() => {
	for (const directory of fixtures.splice(0)) removeFixture(directory, PREFIX);
});

// Stands in for npx, npm, pnpm, yarn and git: records each call with the app
// manifest, .yarnrc.yml and pnpm-workspace.yaml as they were at that moment,
// lets `sv create` write a minimal app and lets the demo checkout write a
// template (with DEMO_YARNRC as its .yarnrc.yml when set).
const AGENT = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [name, ...args] = process.argv.slice(2);
const manifest = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : null;
const yarnrc = existsSync('.yarnrc.yml') ? readFileSync('.yarnrc.yml', 'utf8') : null;
const yarnLock = existsSync('yarn.lock') ? readFileSync('yarn.lock', 'utf8') : null;
const workspace = existsSync('pnpm-workspace.yaml') ? readFileSync('pnpm-workspace.yaml', 'utf8') : null;
appendFileSync(process.env.AGENT_LOG, JSON.stringify({ name, args, manifest, yarnrc, yarnLock, workspace }) + '\\n');
if (name === 'pnpm' && process.env.FAIL_INSTALL === 'yes' && args[0] !== 'dlx') process.exit(1);
if (name === 'git' && args[0] === 'clone') mkdirSync(join(args[args.length - 1], '.git'), { recursive: true });
if (name === 'git' && args[0] === 'fetch' && process.env.FAIL_DEMO_FETCH === 'yes') process.exit(1);
if (name === 'git' && args[0] === 'checkout') {
	writeFileSync(join('.git', 'HEAD'), process.env.DEMO_MISMATCH || args[args.length - 1] + '\\n');
	const demoPkg = { name: 'demo', private: true, scripts: { dev: 'vite dev', preview: 'vite preview' } };
	if (process.env.DEMO_PNPM) demoPkg.pnpm = JSON.parse(process.env.DEMO_PNPM);
	writeFileSync('package.json', JSON.stringify(demoPkg, null, '\\t'));
	writeFileSync('README.md', '# Demo');
	if (process.env.DEMO_YARNRC) writeFileSync('.yarnrc.yml', process.env.DEMO_YARNRC);
	if (process.env.DEMO_YARNLOCK) writeFileSync('yarn.lock', process.env.DEMO_YARNLOCK);
	if (process.env.DEMO_WORKSPACE) writeFileSync('pnpm-workspace.yaml', process.env.DEMO_WORKSPACE);
}
if ((name === 'npx' || name === 'bunx' || (name === 'pnpm' && args[0] === 'dlx')) && args.includes('create')) {
	const app = args[args.indexOf('create') + 1];
	mkdirSync(join(app, 'src', 'routes'), { recursive: true });
	writeFileSync(join(app, 'package.json'), JSON.stringify({ name: app, private: true, scripts: { dev: 'vite dev', build: 'vite build', preview: 'vite preview' }, devDependencies: { '@sveltejs/adapter-auto': '^7.0.0', '@sveltejs/kit': '^2.0.0' } }, null, '\\t'));
	writeFileSync(join(app, 'README.md'), '# sv');
}
`;

function scaffold(userAgent, { template = 'minimal', demoYarnrc = '', demoYarnLock = '', demoWorkspace = '', demoPnpm = '', mismatch = false, failDemoFetch = false, failInstall = false, omitBins = [] } = {}) {
	const root = mkdtempSync(join(tmpdir(), PREFIX));
	fixtures.push(root);
	const bin = join(root, 'bin');
	const work = join(root, 'work');
	for (const directory of [bin, work]) mkdirSync(directory);
	writeFileSync(join(bin, 'agent.mjs'), AGENT);
	for (const name of ['npx', 'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'git']) {
		if (omitBins.includes(name)) continue;
		if (process.platform === 'win32') {
			writeFileSync(join(bin, name + '.cmd'), '@"' + process.execPath + '" "%~dp0agent.mjs" ' + name + ' %*\r\n');
		} else {
			writeFileSync(join(bin, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + join(bin, 'agent.mjs') + '" ' + name + ' "$@"\n');
			chmodSync(join(bin, name), 0o755);
		}
	}
	const log = join(root, 'agent.log');
	// Windows environment names ignore case; drop every spelling before setting one.
	const replaced = new Set(['PATH', 'NPM_CONFIG_USER_AGENT', 'AGENT_LOG', 'DEMO_YARNRC', 'DEMO_YARNLOCK', 'DEMO_WORKSPACE', 'DEMO_PNPM', 'DEMO_MISMATCH', 'FAIL_DEMO_FETCH', 'FAIL_INSTALL']);
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !replaced.has(key.toUpperCase())));
	const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	const result = spawnSync(process.execPath, [cli, 'app', '--template', template], {
		cwd: work,
		input: '',
		encoding: 'utf8',
		env: { ...env, PATH: omitBins.length ? bin : bin + delimiter + path, npm_config_user_agent: userAgent, AGENT_LOG: log, DEMO_YARNRC: demoYarnrc, DEMO_YARNLOCK: demoYarnLock, DEMO_WORKSPACE: demoWorkspace, DEMO_PNPM: demoPnpm, DEMO_MISMATCH: mismatch ? 'wrong-revision' : '', FAIL_DEMO_FETCH: failDemoFetch ? 'yes' : '', FAIL_INSTALL: failInstall ? 'yes' : '' }
	});
	const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
	const app = join(work, 'app');
	const manifestPath = join(app, 'package.json');
	const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
	const yarnrcPath = join(app, '.yarnrc.yml');
	const yarnrc = existsSync(yarnrcPath) ? readFileSync(yarnrcPath, 'utf8') : null;
	const yarnLockPath = join(app, 'yarn.lock');
	const yarnLock = existsSync(yarnLockPath) ? readFileSync(yarnLockPath, 'utf8') : null;
	const workspacePath = join(app, 'pnpm-workspace.yaml');
	const workspace = existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : null;
	return { result, calls, app, manifest, yarnrc, yarnLock, workspace };
}

describe('pnpm scaffold installs', () => {
	const PNPM12 = 'pnpm/12.29.0 npm/? node/v22.24.0 linux x64';

	it.each(['minimal', 'example', 'demo'])('prepares pnpm-workspace.yaml and pins before installing %s on pnpm 12', (template) => {
		const { result, calls, manifest, workspace } = scaffold(PNPM12, { template });
		expect(result.status, result.stderr).toBe(0);
		const commands = calls.filter((call) => call.name === 'pnpm' && call.args[0] !== 'dlx');
		if (template !== 'demo') {
			expect(calls.some((call) => call.name === 'pnpm' && call.args[0] === 'dlx' && call.args.includes('create'))).toBe(true);
		}
		expect(commands.map((c) => c.args)).toEqual([['install'], ['run', 'build']]);
		expect(commands[0].workspace).toContain('svelte-adapter-uws: true');
		expect(commands[0].workspace.includes('\n  esbuild: true\n')).toBe(template === 'demo');
		expect(commands[0].workspace).toContain('"svelte-adapter-uws>uWebSockets.js": "-"');
		expect(workspace).toBe(commands[0].workspace);
		expect(commands[0].manifest.dependencies['uWebSockets.js']).toBe(SCAFFOLD_UWS_SPEC);
		expect(manifest.dependencies['svelte-adapter-uws']).toBe(SCAFFOLD_ADAPTER_SPEC.split('@')[1]);
		expect(manifest.dependencies['svelte-realtime']).toBe(SCAFFOLD_REALTIME_SPEC.split('@')[1]);
		if (template === 'demo') expect(manifest.dependencies).toHaveProperty('svelte-adapter-uws-extensions');
		else expect(manifest.devDependencies).toHaveProperty('ws');
	}, PROCESS_TEST_TIMEOUT);

	// These versions stop with "packages field missing or empty" on a
	// pnpm-workspace.yaml that only holds settings.
	it.each([
		['pnpm/8.15.9', undefined],
		['pnpm/9.15.9', undefined],
		['pnpm/10.0.0', { onlyBuiltDependencies: ['svelte-adapter-uws'], overrides: { 'svelte-adapter-uws>uWebSockets.js': '-' } }]
	])('writes no pnpm-workspace.yaml for %s', (agent, settings) => {
		const { result, calls } = scaffold(agent);
		expect(result.status, result.stderr).toBe(0);
		const { workspace, manifest } = calls.find((call) => call.name === 'pnpm' && call.args[0] === 'install');
		expect(workspace).toBeNull();
		expect(manifest.pnpm).toEqual(settings);
		expect(manifest.dependencies['uWebSockets.js']).toBe(SCAFFOLD_UWS_SPEC);
	}, PROCESS_TEST_TIMEOUT);

	it.each(['pnpm/11.29.1', 'pnpm'])('writes pnpm-workspace.yaml for %s', (agent) => {
		const { result, calls, workspace } = scaffold(agent);
		expect(result.status, result.stderr).toBe(0);
		const install = calls.find((call) => call.name === 'pnpm' && call.args[0] === 'install');
		expect(install.workspace).toContain('svelte-adapter-uws: true');
		expect(workspace).toBe(install.workspace);
	}, PROCESS_TEST_TIMEOUT);

	it('merges existing pnpm 10 onlyBuiltDependencies and overrides instead of overwriting them', () => {
		const existing = JSON.stringify({ onlyBuiltDependencies: ['esbuild'], overrides: { foo: '1.0.0' } });
		const { result, manifest } = scaffold('pnpm/10.34.10', { template: 'demo', demoPnpm: existing });
		expect(result.status, result.stderr).toBe(0);
		expect(manifest.pnpm).toEqual({
			onlyBuiltDependencies: ['esbuild', 'svelte-adapter-uws'],
			overrides: { foo: '1.0.0', 'svelte-adapter-uws>uWebSockets.js': '-' }
		});
	}, PROCESS_TEST_TIMEOUT);

	it('stops without clobbering an existing pnpm-workspace.yaml in the demo template', () => {
		const existing = 'packages:\n  - apps/*\n';
		const { result, calls, workspace } = scaffold(PNPM12, { template: 'demo', demoWorkspace: existing });
		expect(result.status).toBe(1);
		expect(result.stdout + result.stderr).toContain('pnpm-workspace.yaml');
		expect(result.stdout + result.stderr).toContain('svelte-adapter-uws: true');
		expect(workspace).toBe(existing);
		expect(calls.some((call) => call.name === 'pnpm')).toBe(false);
	}, PROCESS_TEST_TIMEOUT);

	it('leaves a complete, retryable example if installation fails', () => {
		const { result, app, calls, manifest, workspace } = scaffold(PNPM12, { template: 'example', failInstall: true });
		expect(result.status).toBe(1);
		expect(calls.filter((call) => call.name === 'pnpm' && call.args[0] !== 'dlx').map((c) => c.args)).toEqual([['install']]);
		expect(manifest.devDependencies).not.toHaveProperty('@sveltejs/adapter-auto');
		expect(manifest.dependencies['uWebSockets.js']).toBe(SCAFFOLD_UWS_SPEC);
		expect(workspace).toContain('svelte-adapter-uws: true');
		expect(existsSync(join(app, 'vite.config.ts'))).toBe(true);
		expect(existsSync(join(app, 'src', 'hooks.ws.ts'))).toBe(true);
		expect(existsSync(join(app, 'src', 'live', 'counter.ts'))).toBe(true);
	}, PROCESS_TEST_TIMEOUT);
});

describe('production server commands', () => {
	const agents = { npm: 'npm/11.6.0', pnpm: 'pnpm/12.29.0', yarn: 'yarn/4.19.0' };
	const runs = Object.entries(agents).flatMap(([agent, ua]) => ['minimal', 'example'].map((template) => [agent, template, ua]));

	it.each(runs)('a %s project from the %s template previews and documents node build', (agent, template, ua) => {
		const { result, app, calls } = scaffold(ua, { template });
		expect(result.status, result.stderr).toBe(0);
		const build = calls.find((call) => call.name === agent && call.args[0] === 'run');
		expect(build.manifest.scripts).toEqual({ dev: 'vite dev', build: 'vite build', preview: 'node build' });
		expect(readFileSync(join(app, 'package.json'), 'utf8')).toContain('\n\t"scripts"');
		const readme = readFileSync(join(app, 'README.md'), 'utf8');
		const commands = [...readme.matchAll(/```sh\n([^]*?)```/g)].map((match) => match[1].trim().split('\n'));
		expect(commands).toEqual([[agent + ' run dev'], [agent + ' run build', 'node build']]);
		expect(readme).toMatch(/^# app\n/);
		for (const path of ['src/live/', 'src/hooks.ws.ts', 'https://svelte-realtime.dev']) expect(readme).toContain(path);
		expect(readme.includes('src/live/counter.ts')).toBe(template === 'example');
	}, PROCESS_TEST_TIMEOUT);

	it.each(Object.entries(agents))('a %s demo previews on the node server and keeps its README', (agent, ua) => {
		const { result, app, manifest } = scaffold(ua, { template: 'demo' });
		expect(result.status, result.stderr).toBe(0);
		expect(manifest.scripts).toEqual({ dev: 'vite dev', preview: 'node --env-file-if-exists=.env build' });
		expect(readFileSync(join(app, 'README.md'), 'utf8')).toBe('# Demo');
	}, PROCESS_TEST_TIMEOUT);

	it('preserves manifest indentation across tabs, spaces, and single-line JSON', () => {
		expect(editManifest('{\n\t"name": "a"\n}\n', (m) => ({ ...m, ok: true }))).toBe('{\n\t"name": "a",\n\t"ok": true\n}\n');
		expect(editManifest('{\n    "name": "a"\n}\n', (m) => ({ ...m, ok: true }))).toBe('{\n    "name": "a",\n    "ok": true\n}\n');
		expect(editManifest('{"name":"a"}', (m) => ({ ...m, ok: true }))).toBe('{\n  "name": "a",\n  "ok": true\n}\n');
	});

	it('names the fields upgrade() receives in the generated hooks file', () => {
		const { app } = scaffold('npm/11.6.0');
		const hooks = readFileSync(join(app, 'src', 'hooks.ws.ts'), 'utf8');
		expect(hooks).not.toContain('req.');
		for (const field of ['cookies.session', 'headers.authorization', 'remoteAddress', 'requestId', 'traceContext']) expect(hooks).toContain(field);
		expect(hooks).toContain("import type { UpgradeContext } from 'svelte-adapter-uws';");
		expect(hooks).toContain('upgrade({ cookies }: UpgradeContext)');
	}, PROCESS_TEST_TIMEOUT);
});

describe('scaffolded uWebSockets.js resolution', () => {
	it('adds the release archive under resolutions and keeps existing entries', () => {
		const manifest = { name: 'app', resolutions: { other: '1.0.0' } };
		expect(withNativeResolution(manifest)).toEqual({ name: 'app', resolutions: { other: '1.0.0', 'uWebSockets.js': SCAFFOLD_UWS_SPEC } });
		expect(manifest.resolutions).toEqual({ other: '1.0.0' });
	});

	it('writes the resolution before the first yarn install', () => {
		const { result, calls, manifest } = scaffold('yarn/1.22.22 npm/? node/v22.17.0 linux x64');
		expect(result.status, result.stderr).toBe(0);
		const installs = calls.filter((call) => call.name === 'yarn' && call.args[0] === 'add');
		expect(installs.length).toBeGreaterThan(0);
		for (const call of installs) expect(call.manifest.resolutions).toEqual({ 'uWebSockets.js': SCAFFOLD_UWS_SPEC });
		expect(manifest.resolutions).toEqual({ 'uWebSockets.js': SCAFFOLD_UWS_SPEC });
		expect(manifest.devDependencies).not.toHaveProperty('@sveltejs/adapter-auto');
	}, PROCESS_TEST_TIMEOUT);

	it('leaves npm installs without resolutions', () => {
		const { result, calls, manifest } = scaffold('npm/11.6.0 node/v22.17.0 linux x64');
		expect(result.status, result.stderr).toBe(0);
		expect(calls.some((call) => call.name === 'npm' && call.args[0] === 'install')).toBe(true);
		expect(manifest).not.toHaveProperty('resolutions');
	}, PROCESS_TEST_TIMEOUT);
});

describe('yarn installs the release archive with the node-modules linker', () => {
	const YARN = 'yarn/4.19.0 npm/? node/v24.24.0 linux x64';
	const LINKER = 'nodeLinker: node-modules\n';
	const yarnAdds = (calls) => calls.filter((call) => call.name === 'yarn' && call.args[0] === 'add');

	it('names the package for yarn and passes the bare archive URL to other agents', () => {
		expect(nativeInstallSpec('yarn')).toBe('uWebSockets.js@' + SCAFFOLD_UWS_SPEC);
		for (const agent of ['npm', 'pnpm', 'bun']) expect(nativeInstallSpec(agent)).toBe(SCAFFOLD_UWS_SPEC);
	});

	it('adds the linker without overwriting an existing .yarnrc.yml', () => {
		expect(withNodeModulesLinker(null)).toEqual({ content: LINKER, linker: null });
		expect(withNodeModulesLinker('')).toEqual({ content: LINKER, linker: null });
		expect(withNodeModulesLinker('enableTelemetry: false\n')).toEqual({ content: 'enableTelemetry: false\n' + LINKER, linker: null });
		expect(withNodeModulesLinker('enableTelemetry: false')).toEqual({ content: 'enableTelemetry: false\n' + LINKER, linker: null });
		expect(withNodeModulesLinker('enableTelemetry: false\r\n')).toEqual({ content: 'enableTelemetry: false\r\nnodeLinker: node-modules\r\n', linker: null });
		expect(withNodeModulesLinker('# nodeLinker: pnp\n')).toEqual({ content: '# nodeLinker: pnp\n' + LINKER, linker: null });
		expect(withNodeModulesLinker('nodeLinker: node-modules\n')).toEqual({ content: null, linker: null });
		expect(withNodeModulesLinker('nodeLinker: "node-modules"\r\n')).toEqual({ content: null, linker: null });
		expect(withNodeModulesLinker('yarnPath: .yarn/releases/yarn.cjs\nnodeLinker: pnp\n')).toEqual({ content: null, linker: 'pnp' });
		expect(withNodeModulesLinker("nodeLinker: 'pnpm'\n")).toEqual({ content: null, linker: 'pnpm' });
	});

	it.each(['minimal', 'example'])('installs the named archive and verifies the %s scaffold with Yarn 4', (template) => {
		const { result, calls, yarnrc, yarnLock } = scaffold(YARN, { template });
		expect(result.status, result.stderr).toBe(0);
		const adds = yarnAdds(calls);
		for (const call of adds) {
			expect(call.yarnrc).toBe(LINKER);
			expect(call.yarnLock).toBe('');
			expect(call.manifest.resolutions['uWebSockets.js']).toBe(SCAFFOLD_UWS_SPEC);
		}
		expect(adds.map((call) => call.args)).toContainEqual(['add', 'uWebSockets.js@' + SCAFFOLD_UWS_SPEC]);
		expect(adds.flatMap((call) => call.args)).not.toContain(SCAFFOLD_UWS_SPEC);
		expect(calls.slice(-2).map(({ name, args }) => [name, ...args])).toEqual([
			['yarn', 'add', '-D', 'ws'],
			['yarn', 'run', 'build']
		]);
		expect(yarnrc).toBe(LINKER);
		expect(yarnLock).toBe('');
	}, PROCESS_TEST_TIMEOUT);

	it('preserves an existing yarn.lock in the demo template and creates an empty one when absent', () => {
		const existing = '# existing yarn lockfile\n';
		const kept = scaffold(YARN, { template: 'demo', demoYarnLock: existing });
		expect(kept.result.status, kept.result.stderr).toBe(0);
		expect(kept.yarnLock).toBe(existing);
		for (const call of yarnAdds(kept.calls)) expect(call.yarnLock).toBe(existing);

		const created = scaffold(YARN, { template: 'demo' });
		expect(created.result.status, created.result.stderr).toBe(0);
		expect(created.yarnLock).toBe('');
		for (const call of yarnAdds(created.calls)) expect(call.yarnLock).toBe('');
	}, PROCESS_TEST_TIMEOUT);

	it('leaves npm without a .yarnrc.yml and with the bare archive URL', () => {
		const { result, calls, yarnrc } = scaffold('npm/11.6.0 node/v22.17.0 linux x64');
		expect(result.status, result.stderr).toBe(0);
		const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
		const { packages } = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
		const adapter = packages['node_modules/svelte-adapter-uws'];
		const installs = calls.filter((call) => call.name === 'npm').map((call) => call.args);
		expect(installs).toContainEqual(['install', 'svelte-adapter-uws@' + adapter.version, 'svelte-realtime@' + pkg.version]);
		expect(installs).toContainEqual(['install', SCAFFOLD_UWS_SPEC]);
		expect(yarnrc).toBeNull();
	}, PROCESS_TEST_TIMEOUT);

	it('stops before invoking a package manager and removes the orphan directory when the demo checkout fails', () => {
		const mismatch = scaffold('npm', { template: 'demo', mismatch: true });
		expect(mismatch.result.status).not.toBe(0);
		expect(mismatch.calls.some(call => call.name === 'git' && call.args[0] === 'checkout')).toBe(true);
		expect(mismatch.calls.filter(call => call.name !== 'git')).toEqual([]);
		expect(existsSync(mismatch.app)).toBe(false);

		const failedFetch = scaffold('npm', { template: 'demo', failDemoFetch: true });
		expect(failedFetch.result.status).not.toBe(0);
		expect(failedFetch.calls.some(call => call.name === 'git' && call.args[0] === 'fetch')).toBe(true);
		expect(failedFetch.calls.filter(call => call.name !== 'git')).toEqual([]);
		expect(existsSync(failedFetch.app)).toBe(false);
	}, PROCESS_TEST_TIMEOUT);

	it('scaffolds with bunx in a bun-only environment without npx on PATH', () => {
		const { result, calls } = scaffold('bun/1.2.0', { template: 'minimal', omitBins: ['npx', 'npm', 'pnpm', 'yarn'] });
		expect(result.status, result.stderr).toBe(0);
		expect(calls.some(call => call.name === 'bunx' && call.args.includes('create'))).toBe(true);
		expect(calls.some(call => call.name === 'npx')).toBe(false);
	}, PROCESS_TEST_TIMEOUT);

	it('installs the full demo tuple after checkout, then runs the production build', () => {
		const { result, calls } = scaffold('npm', { template: 'demo' });
		expect(result.status, result.stderr).toBe(0);
		const commands = calls.filter(call => call.name === 'npm').map(call => call.args);
		expect(commands[0]).toEqual([
			'install', SCAFFOLD_ADAPTER_SPEC, expect.stringMatching(/^svelte-adapter-uws-extensions@/), SCAFFOLD_REALTIME_SPEC
		]);
		expect(commands[1]).toEqual(['install', SCAFFOLD_UWS_SPEC]);
		expect(commands.at(-1)).toEqual(['run', 'build']);
	}, PROCESS_TEST_TIMEOUT);

	it('applies the linker and the named archive to the demo template too', () => {
		const { result, calls, manifest, yarnrc } = scaffold(YARN, { template: 'demo' });
		expect(result.status, result.stderr).toBe(0);
		const adds = yarnAdds(calls);
		expect(adds.length).toBeGreaterThan(0);
		for (const call of adds) expect(call.yarnrc).toBe(LINKER);
		expect(adds.map((call) => call.args)).toContainEqual(['add', 'uWebSockets.js@' + SCAFFOLD_UWS_SPEC]);
		expect(manifest.resolutions).toEqual({ 'uWebSockets.js': SCAFFOLD_UWS_SPEC });
		expect(yarnrc).toBe(LINKER);
	}, PROCESS_TEST_TIMEOUT);

	it('adds the linker line to a template .yarnrc.yml that sets none', () => {
		const { result, yarnrc } = scaffold(YARN, { template: 'demo', demoYarnrc: 'enableTelemetry: false\n' });
		expect(result.status, result.stderr).toBe(0);
		expect(yarnrc).toBe('enableTelemetry: false\n' + LINKER);
	}, PROCESS_TEST_TIMEOUT);

	it('keeps a template .yarnrc.yml that picks another linker and says what the adapter needs', () => {
		const { result, yarnrc } = scaffold(YARN, { template: 'demo', demoYarnrc: 'nodeLinker: pnp\n' });
		expect(result.status, result.stderr).toBe(0);
		expect(yarnrc).toBe('nodeLinker: pnp\n');
		expect(result.stdout).toContain('.yarnrc.yml sets nodeLinker: pnp; svelte-adapter-uws needs nodeLinker: node-modules.');
	}, PROCESS_TEST_TIMEOUT);
});
