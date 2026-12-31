import { afterEach, expect, it } from 'vitest';
import { spawnSync, PROCESS_TEST_TIMEOUT, removeFixture } from './process-fixtures.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { adapterNewerThan } from './helpers/adapter-features.js';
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

// Fails the way the real addon does on a system with an older glibc.
const OLD_GLIBC = `const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
	if (request === 'uWebSockets.js') throw new Error("libc.so.6: version \`GLIBC_2.38' not found");
	return load.call(this, request, ...rest);
};
`;

// Adapters through 0.6.0-next.99 carry the addon in their own package.
it.runIf(adapterNewerThan('0.6.0-next.99'))('stops at the build and says what to change when the native addon does not load', () => {
	const fixture = mkdtempSync(join(import.meta.dirname, '.scaffold-prerequisite-'));
	fixtures.push(fixture);
	const files = {
		'package.json': '{"private":true,"type":"module"}',
		'src/app.html': '<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>',
		'src/routes/+page.svelte': '<h1>svelte-realtime</h1>',
		'old-glibc.cjs': OLD_GLIBC
	};
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(dirname(join(fixture, file)), { recursive: true });
		writeFileSync(join(fixture, file), text);
	}
	const link = join(fixture, 'node_modules', 'svelte-realtime');
	mkdirSync(dirname(link));
	symlinkSync(join(import.meta.dirname, '..'), link, 'junction');
	const logs = [];
	try {
		expect(() => checkScaffoldBuild({ fixture, log: line => logs.push(line), run(file, args, options) {
			return spawnSync(file, ['--require', join(fixture, 'old-glibc.cjs'), ...args], {
				...options, env: { ...options.env, VITEST: undefined }, timeout: 90_000
			});
		} })).toThrow(/Scaffold verification command failed/);
	} finally {
		unlinkSync(link);
	}
	const output = logs.join('\n');
	expect(output).toContain('Building the production app');
	expect(output).toContain('[ADAPTER-ERR-NATIVE-LOAD]');
	expect(output).toContain('Use a system with glibc 2.38 or newer');
	expect(output).not.toContain('Production build verified');
	expect(existsSync(join(fixture, 'build'))).toBe(false);
}, PROCESS_TEST_TIMEOUT);
