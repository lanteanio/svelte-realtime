import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROCESS_TEST_TIMEOUT, removeFixture, spawnSync } from './process-fixtures.js';
import { SCAFFOLD_ADAPTER_SPEC, SCAFFOLD_REALTIME_SPEC, SCAFFOLD_UWS_SPEC, nativeInstallSpec, withNativeResolution, withNodeModulesLinker } from '../src/cli-utils.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PREFIX = 'realtime-cli-native-';
const fixtures = [];

afterEach(() => {
	for (const directory of fixtures.splice(0)) removeFixture(directory, PREFIX);
});

// Stands in for npx, npm, yarn and git: records each call with the app manifest
// and .yarnrc.yml as they were at that moment, lets `sv create` write a minimal
// app and lets the demo checkout write a template (with DEMO_YARNRC as its
// .yarnrc.yml when set).
const AGENT = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [name, ...args] = process.argv.slice(2);
const manifest = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : null;
const yarnrc = existsSync('.yarnrc.yml') ? readFileSync('.yarnrc.yml', 'utf8') : null;
appendFileSync(process.env.AGENT_LOG, JSON.stringify({ name, args, manifest, yarnrc }) + '\\n');
if (name === 'git' && args[0] === 'clone') mkdirSync(join(args[args.length - 1], '.git'), { recursive: true });
if (name === 'git' && args[0] === 'checkout') {
	writeFileSync(join('.git', 'HEAD'), process.env.DEMO_MISMATCH || args[args.length - 1] + '\\n');
	writeFileSync('package.json', JSON.stringify({ name: 'demo', private: true }));
	if (process.env.DEMO_YARNRC) writeFileSync('.yarnrc.yml', process.env.DEMO_YARNRC);
}
if (name === 'npx' && args.includes('create')) {
	const app = args[args.indexOf('create') + 1];
	mkdirSync(join(app, 'src', 'routes'), { recursive: true });
	writeFileSync(join(app, 'package.json'), JSON.stringify({ name: app, private: true, devDependencies: { '@sveltejs/adapter-auto': '^7.0.0', '@sveltejs/kit': '^2.0.0' } }));
}
`;

function scaffold(userAgent, { template = 'minimal', demoYarnrc = '', mismatch = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), PREFIX));
	fixtures.push(root);
	const bin = join(root, 'bin');
	const work = join(root, 'work');
	for (const directory of [bin, work]) mkdirSync(directory);
	writeFileSync(join(bin, 'agent.mjs'), AGENT);
	for (const name of ['npx', 'npm', 'yarn', 'git']) {
		if (process.platform === 'win32') {
			writeFileSync(join(bin, name + '.cmd'), '@node "%~dp0agent.mjs" ' + name + ' %*\r\n');
		} else {
			writeFileSync(join(bin, name), '#!/bin/sh\nexec node "$(dirname "$0")/agent.mjs" ' + name + ' "$@"\n');
			chmodSync(join(bin, name), 0o755);
		}
	}
	const log = join(root, 'agent.log');
	// Windows environment names ignore case; drop every spelling before setting one.
	const replaced = new Set(['PATH', 'NPM_CONFIG_USER_AGENT', 'AGENT_LOG', 'DEMO_YARNRC', 'DEMO_MISMATCH']);
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !replaced.has(key.toUpperCase())));
	const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	const result = spawnSync(process.execPath, [cli, 'app', '--template', template], {
		cwd: work,
		input: '',
		encoding: 'utf8',
		env: { ...env, PATH: bin + delimiter + path, npm_config_user_agent: userAgent, AGENT_LOG: log, DEMO_YARNRC: demoYarnrc, DEMO_MISMATCH: mismatch ? 'wrong-revision' : '' }
	});
	const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	const manifest = JSON.parse(readFileSync(join(work, 'app', 'package.json'), 'utf8'));
	const yarnrcPath = join(work, 'app', '.yarnrc.yml');
	const yarnrc = existsSync(yarnrcPath) ? readFileSync(yarnrcPath, 'utf8') : null;
	return { result, calls, manifest, yarnrc };
}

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
		const { result, calls, yarnrc } = scaffold(YARN, { template });
		expect(result.status, result.stderr).toBe(0);
		const adds = yarnAdds(calls);
		for (const call of adds) {
			expect(call.yarnrc).toBe(LINKER);
			expect(call.manifest.resolutions['uWebSockets.js']).toBe(SCAFFOLD_UWS_SPEC);
		}
		expect(adds.map((call) => call.args)).toContainEqual(['add', 'uWebSockets.js@' + SCAFFOLD_UWS_SPEC]);
		expect(adds.flatMap((call) => call.args)).not.toContain(SCAFFOLD_UWS_SPEC);
		expect(calls.slice(-2).map(({ name, args }) => [name, ...args])).toEqual([
			['yarn', 'exec', 'svelte-adapter-uws-preflight'],
			['yarn', 'run', 'build']
		]);
		expect(yarnrc).toBe(LINKER);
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

	it('stops before invoking a package manager when the demo checkout does not match', () => {
		const { result, calls } = scaffold('npm', { template: 'demo', mismatch: true });
		expect(result.status).not.toBe(0);
		expect(calls.some(call => call.name === 'git' && call.args[0] === 'checkout')).toBe(true);
		expect(calls.filter(call => call.name !== 'git')).toEqual([]);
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
