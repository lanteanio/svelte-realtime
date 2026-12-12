import { afterEach, expect, it } from 'vitest';
import { spawnSync, PROCESS_TEST_TIMEOUT, removeFixture } from './process-fixtures.js';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkScaffoldBuild } from '../scripts/check-scaffold-build.js';
import { scaffoldPlatformError } from '../src/cli-utils.js';

const fixtures = [];
it('keeps npx independent of application peers', () => {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	for (const name of ['svelte', '@sveltejs/kit', 'vite', 'svelte-adapter-uws', 'svelte-adapter-ws', 'svelte-adapter-bunserve']) {
		expect(pkg.peerDependencies[name]).toBeTruthy();
		expect(pkg.peerDependenciesMeta[name]?.optional).toBe(true);
		expect(pkg.dependencies[name]).toBeUndefined();
	}
});

it.each([
	['linux', 'arm64', '2.38', null],
	['linux', 'x64', '2.40', null],
	['win32', 'x64', undefined, null],
	['darwin', 'arm64', undefined, null],
	['darwin', 'x64', undefined, null],
	['win32', 'arm64', undefined, /win32\/arm64/],
	['linux', 'ppc64', '2.39', /linux\/ppc64/],
	['linux', 'arm64', undefined, /musl/],
	['linux', 'x64', '2.9', /glibc 2\.9/]
])('checks the native platform before installation on %s/%s %s', (platform, arch, version, expected) => {
	const error = scaffoldPlatformError(platform, arch, () => version);
	if (expected) expect(error).toMatch(expected);
	else expect(error).toBeNull();
});

it.each(['minimal', 'example', 'demo'])('refuses unsupported libc before creating a %s project', template => {
	const fixture = mkdtempSync(join(import.meta.dirname, '.scaffold-prerequisite-'));
	fixtures.push(fixture);
	const cli = new URL('../src/cli.js', import.meta.url).href;
	const code = `
		Object.defineProperty(process, 'platform', { value: 'linux' });
		Object.defineProperty(process, 'arch', { value: 'x64' });
		process.report.getReport = () => ({ header: { glibcVersionRuntime: '2.36' } });
		process.argv = ['node', 'cli.js', 'target', '--template', '${template}'];
		await import(${JSON.stringify(cli)});
	`;
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
		cwd: fixture, encoding: 'utf8', env: { ...process.env, PATH: '' }
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('requires glibc >= 2.38');
	expect(result.stderr).toContain('Found glibc 2.36');
	expect(existsSync(join(fixture, 'target'))).toBe(false);
}, PROCESS_TEST_TIMEOUT);

afterEach(() => {
	for (const fixture of fixtures.splice(0)) {
		removeFixture(fixture, '.scaffold-prerequisite-', import.meta.dirname);
	}
});

it.each(['missing', 'empty'])('names the missing fixture install with a %s dependency directory', state => {
	const fixture = mkdtempSync(join(import.meta.dirname, '.scaffold-prerequisite-'));
	fixtures.push(fixture);
	if (state === 'empty') mkdirSync(join(fixture, 'node_modules'));
	const commands = [];
	expect(() => checkScaffoldBuild({ fixture, run(file) { commands.push(file); } }))
		.toThrow('Install fixture dependencies first: npm ci --prefix test/fixture');
	expect(commands).toEqual([]);
	expect(existsSync(join(fixture, 'build'))).toBe(false);
});

it.each([
	['Node below the supported floor', { nodeVersion: '20.0.0' }, /node.*requires/i],
	['older glibc', { platform: 'linux', arch: 'x64', libc: { name: 'glibc', version: '2.37' } }, /glibc.*2\.38/i],
	['musl', { platform: 'linux', arch: 'x64', libc: { name: 'musl', version: null } }, /musl/i],
	['unsupported architecture', { platform: 'linux', arch: 'ppc64', libc: { name: 'glibc', version: '2.38' } }, /ppc64/i]
])('stops before building on %s using the installed adapter preflight', (_name, profile, expected) => {
	const fixture = mkdtempSync(join(import.meta.dirname, '.scaffold-prerequisite-'));
	fixtures.push(fixture);
	const dependency = join(fixture, 'node_modules', 'svelte-realtime');
	mkdirSync(dependency, { recursive: true });
	copyFileSync(join(import.meta.dirname, '..', 'package.json'), join(dependency, 'package.json'));
	writeFileSync(join(fixture, 'package.json'), '{"private":true,"type":"module"}');
	const logs = [], commands = [];
	expect(() => checkScaffoldBuild({ fixture, log: line => logs.push(line), run(file, args, options) {
		commands.push(args);
		if (args[0].endsWith('preflight.js')) {
			// Execute the installed policy and native import in a fresh process,
			// supplying one unsupported host dimension at its public probe seam.
			const code = `import { runPreflight } from ${JSON.stringify(pathToFileURL(args[0]).href)};
const result = await runPreflight(${JSON.stringify(profile)});
if (!result.ok) process.exitCode = 1;`;
			return spawnSync(file, ['--input-type=module', '-e', code], options);
		}
		throw new Error('The build ran before prerequisites passed');
	} })).toThrow(/Scaffold verification command failed/);
	expect(commands).toHaveLength(1);
	expect(logs.join('\n')).toMatch(expected);
	expect(logs.join('\n')).toContain('preflight FAILED at prerequisite boundary');
	expect(logs.join('\n')).not.toContain('Building the production app');
	expect(existsSync(join(fixture, 'build'))).toBe(false);
}, PROCESS_TEST_TIMEOUT);
