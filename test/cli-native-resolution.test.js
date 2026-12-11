import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROCESS_TEST_TIMEOUT, removeFixture, spawnSync } from './process-fixtures.js';
import { SCAFFOLD_UWS_SPEC, withNativeResolution } from '../src/cli-utils.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PREFIX = 'realtime-cli-native-';
const fixtures = [];

afterEach(() => {
	for (const directory of fixtures.splice(0)) removeFixture(directory, PREFIX);
});

// Stands in for npx, npm and yarn: records each call with the app manifest as
// it was at that moment, and lets `sv create` write a minimal app.
const AGENT = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [name, ...args] = process.argv.slice(2);
const manifest = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : null;
appendFileSync(process.env.AGENT_LOG, JSON.stringify({ name, args, manifest }) + '\\n');
if (name === 'npx' && args.includes('create')) {
	const app = args[args.indexOf('create') + 1];
	mkdirSync(join(app, 'src'), { recursive: true });
	writeFileSync(join(app, 'package.json'), JSON.stringify({ name: app, private: true, devDependencies: { '@sveltejs/adapter-auto': '^7.0.0', '@sveltejs/kit': '^2.0.0' } }));
}
`;

function scaffold(userAgent) {
	const root = mkdtempSync(join(tmpdir(), PREFIX));
	fixtures.push(root);
	const bin = join(root, 'bin');
	const work = join(root, 'work');
	for (const directory of [bin, work]) mkdirSync(directory);
	writeFileSync(join(bin, 'agent.mjs'), AGENT);
	for (const name of ['npx', 'npm', 'yarn']) {
		if (process.platform === 'win32') {
			writeFileSync(join(bin, name + '.cmd'), '@node "%~dp0agent.mjs" ' + name + ' %*\r\n');
		} else {
			writeFileSync(join(bin, name), '#!/bin/sh\nexec node "$(dirname "$0")/agent.mjs" ' + name + ' "$@"\n');
			chmodSync(join(bin, name), 0o755);
		}
	}
	const log = join(root, 'agent.log');
	// Windows environment names ignore case; drop every spelling before setting one.
	const replaced = new Set(['PATH', 'NPM_CONFIG_USER_AGENT', 'AGENT_LOG']);
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !replaced.has(key.toUpperCase())));
	const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	const result = spawnSync(process.execPath, [cli, 'app', '--template', 'minimal'], {
		cwd: work,
		input: '',
		encoding: 'utf8',
		env: { ...env, PATH: bin + delimiter + path, npm_config_user_agent: userAgent, AGENT_LOG: log }
	});
	const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	const manifest = JSON.parse(readFileSync(join(work, 'app', 'package.json'), 'utf8'));
	return { result, calls, manifest };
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
