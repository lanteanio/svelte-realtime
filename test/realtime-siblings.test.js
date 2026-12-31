import { expect, it, vi } from 'vitest';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { execFileSync, PROCESS_TEST_TIMEOUT, removeFixture } from './process-fixtures.js';
import { resolveNpmCli } from '../scripts/npm-cli.js';
import { lifecycleInstallArgs, resolveLifecycleCuts } from '../scripts/check-production-lifecycle.js';
import { FAMILY, mergeSiblingsRecord, quoteCmdArg, siblingsOf, windowsNpmCommand } from '../scripts/siblings.js';
import { fixtureBuilds, installFixtures, installedBuild, installedCut, keepSiblingCuts, matrixAdapter, selectedCuts } from '../scripts/realtime-siblings.js';
import { peerAdapter } from '../scripts/run-peer-compat.js';
import { prepareSmokeFixture } from '../scripts/smoke.js';

const adapter = 'svelte-adapter-uws';
const extensions = 'svelte-adapter-uws-extensions';
const version = '1.0.0';

// Two archives at one version catch an install that left the old code in place.
function pack(root, name, build) {
	const dir = join(root, 'package');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
	writeFileSync(join(dir, 'index.js'), build);
	const tarball = join(root, name + '-' + build + '.tgz');
	// Relative paths: GNU tar reads a drive letter as a remote host.
	execFileSync('tar', ['-czf', basename(tarball), 'package'], { cwd: root });
	return tarball;
}

it('preserves the first local build across sequential --only installs at the locked version', () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-siblings-only-'));
	try {
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
		env.GIT_CONFIG_NOSYSTEM = '1';
		env.GIT_CONFIG_GLOBAL = join(root, 'empty.gitconfig');
		writeFileSync(env.GIT_CONFIG_GLOBAL, '');
		env.npm_config_offline = 'true';
		// npm run --silent hands its log level down, and npm ls then says nothing about the mismatch.
		env.npm_config_loglevel = 'error';
		const run = (cwd, file, ...args) => execFileSync(file, args, {
			cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: PROCESS_TEST_TIMEOUT
		}).trim();
		const ws = 'svelte-adapter-ws';
		const dependencies = {};
		const addon = 'uWebSockets.js';
		const native = pack(root, addon, 'current');
		for (const name of [adapter, ws]) {
			dependencies[name] = 'file:./' + basename(pack(root, name, 'locked'));
			const dir = join(root, name);
			mkdirSync(dir);
			const optionalDependencies = name === adapter ? { [addon]: 'file:' + native.replaceAll('\\', '/') } : {};
			writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, optionalDependencies }));
			writeFileSync(join(dir, 'index.js'), 'local');
			run(dir, 'git', 'init', '--quiet', '--initial-branch=main');
			run(dir, 'git', 'add', '--', 'package.json', 'index.js');
			run(dir, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
				'-c', 'commit.gpgSign=false', 'commit', '-qm', 'Local build');
		}
		const manifest = join(root, 'package.json');
		writeFileSync(manifest, JSON.stringify({ name: 'svelte-realtime', type: 'module', version, dependencies }));
		writeFileSync(join(root, 'vitest.config.js'), 'export default { test: { globals: true } };');
		writeFileSync(join(root, 'native.test.js'), [
			"import { readFileSync } from 'node:fs';",
			"it('uses the selected native package', () => {",
			"  expect(readFileSync('node_modules/uWebSockets.js/index.js', 'utf8')).toBe('current');",
			"});"
		].join('\n'));
		run(root, process.execPath, resolveNpmCli(), 'install', '--ignore-scripts', '--no-audit', '--no-fund');
		const manifests = () => ['package.json', 'package-lock.json'].map(file => readFileSync(join(root, file)));
		const before = manifests();
		const siblings = (...args) => run(root, process.execPath, resolve('scripts/siblings.js'), '--root', root, ...args);
		siblings('--only', adapter);
		const first = installedCut(root);
		expect(first?.commit).toBe(run(join(root, adapter), 'git', 'rev-parse', 'HEAD'));
		const binding = () => readFileSync(join(root, 'node_modules', addon, 'index.js'), 'utf8');
		expect(binding()).toBe('current');
		const tree = () => run(root, process.execPath, resolveNpmCli(), 'ls', addon);
		expect(tree()).toContain(addon + '@' + version);
		siblings('--only', ws);
		expect(installedCut(root)).toEqual(first);
		expect(binding()).toBe('current');
		expect(tree()).toContain(addon + '@' + version);
		expect(installedCut(root, ws)?.commit).toBe(run(join(root, ws), 'git', 'rev-parse', 'HEAD'));
		expect(manifests()).toEqual(before);
		// First use writes the config bundle, transformed modules and results.
		const modules = join(root, 'node_modules');
		const metadata = () => [modules, join(modules, '.package-lock.json')].map(file => lstatSync(file).mtimeMs);
		const installed = metadata();
		run(root, process.execPath, resolve('node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=1', 'native.test.js');
		expect(tree()).toContain(addon + '@' + version);
		expect(metadata()).toEqual(installed);
		writeFileSync(manifest, JSON.stringify({ ...JSON.parse(before[0]), dependencies: { ...dependencies, [addon]: '9.9.9' } }));
		expect(tree).toThrow(/invalid.*uWebSockets\.js/i);
		writeFileSync(manifest, before[0]);
		// npm silently drops an optional dependency when its URL becomes unavailable.
		unlinkSync(native);
		env.npm_config_cache = join(root, 'empty-cache');
		expect(() => siblings('--only', ws)).toThrow(/uWebSockets.js-current.tgz/);
		expect(binding()).toBe('current');
		env.npm_config_omit = 'optional';
		siblings('--only', ws);
		expect(existsSync(join(root, 'node_modules', addon))).toBe(false);
		unlinkSync(first.tarball);
		expect(siblings('--status')).not.toContain(first.commit.slice(0, 8));
		expect(() => siblings('--only', ws)).toThrow(/svelte-adapter-uws.*--only/);
		expect(manifests()).toEqual(before);
	} finally {
		removeFixture(root, 'realtime-siblings-only-');
	}
}, PROCESS_TEST_TIMEOUT);

it('installs the selected cuts in linked and packed apps and restores each with npm ci', async () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-siblings-'));
	vi.stubEnv('npm_config_offline', 'true');
	try {
		const npm = (cwd, ...args) => execFileSync(process.execPath, [
			resolveNpmCli(), ...args, '--ignore-scripts', '--no-audit', '--no-fund'
		], { cwd });
		const json = (file, value) => writeFileSync(file, JSON.stringify(value));
		json(join(root, 'package.json'), { name: 'svelte-realtime', version, files: ['index.js'] });
		writeFileSync(join(root, 'index.js'), 'before');
		const cuts = {};
		const previous = {};
		for (const name of [adapter, extensions]) {
			previous[name] = pack(root, name, 'old');
			cuts[name] = { version, commit: 'a1234567890b', tarball: pack(root, name, 'new') };
		}
		npm(root, 'install', '--no-save', cuts[adapter].tarball);
		json(join(root, 'node_modules', '.siblings.json'), cuts);
		const modes = { linked: [], packed: ['--install-links'] };
		const before = {};
		for (const [app, flags] of Object.entries(modes)) {
			const dir = join(root, app);
			mkdirSync(dir);
			const local = path => 'file:' + relative(dir, path).replaceAll('\\', '/');
			const dependencies = { [adapter]: local(previous[adapter]), 'svelte-realtime': local(root) };
			if (app === 'linked') dependencies[extensions] = local(previous[extensions]);
			json(join(dir, 'package.json'), { name: app, dependencies });
			npm(dir, 'install', ...flags);
			before[app] = ['package.json', 'package-lock.json'].map(file => readFileSync(join(dir, file)));
		}
		writeFileSync(join(root, 'index.js'), 'after');
		installFixtures(root, modes);
		for (const [app, flags] of Object.entries(modes)) {
			const dir = join(root, app);
			const modules = join(dir, 'node_modules');
			const installed = name => readFileSync(join(modules, name, 'index.js'), 'utf8');
			expect(installed(adapter)).toBe('new');
			expect(installed('svelte-realtime')).toBe('after');
			expect(lstatSync(join(modules, 'svelte-realtime')).isSymbolicLink()).toBe(app === 'linked');
			if (app === 'linked') expect(installed(extensions)).toBe('new');
			else expect(existsSync(join(modules, extensions))).toBe(false);
			expect(['package.json', 'package-lock.json'].map(file => readFileSync(join(dir, file)))).toEqual(before[app]);
			expect(installedBuild(dir)).toContain(cuts[adapter].commit);
			expect(matrixAdapter(root, dir)).toContain(cuts[adapter].commit);
			expect((await peerAdapter(dir, 'kit')).tarball).toBe(cuts[adapter].tarball);
			expect(await peerAdapter(dir, 'adapter')).toBeNull();
			if (app === 'linked') {
				// With --only, npm may keep or restore the other dependency.
				installFixtures(root, modes, { [extensions]: cuts[extensions] });
				expect(installed(extensions)).toBe('new');
				expect(Boolean(installedCut(dir))).toBe(installed(adapter) === 'new');
			}
			// A same-version reinstall can leave the old origin marker behind.
			writeFileSync(join(modules, adapter, 'index.js'), 'old');
			expect(() => matrixAdapter(root, dir)).toThrow(/root adapter cut/);
			expect(installedCut(dir)).toBeNull();
			expect(installedBuild(dir)).not.toContain(cuts[adapter].commit);
			expect(await peerAdapter(dir, 'kit')).toBeNull();
			npm(dir, 'ci', ...flags);
			expect(() => matrixAdapter(root, dir)).toThrow(/root adapter cut/);
			expect(installed(adapter)).toBe('old');
			expect(installedCut(dir)).toBeNull();
			expect(await peerAdapter(dir, 'kit')).toBeNull();
			if (app === 'linked') {
				const selected = join(root, 'node_modules', extensions);
				mkdirSync(selected);
				json(join(selected, 'package.json'), { name: extensions, version });
				writeFileSync(join(selected, 'index.js'), 'new');
				expect(selectedCuts(root, dir)).toEqual([
					{ name: adapter, ...cuts[adapter] },
					{ name: extensions, ...cuts[extensions] }
				]);
				expect(() => fixtureBuilds(root, dir)).toThrow(/root adapter cut/);
				expect(() => resolveLifecycleCuts(root, dir)).toThrow(/root adapter cut/);
				expect(keepSiblingCuts(root, app, flags)).toBe(true);
				expect([installed(adapter), installed(extensions)]).toEqual(['new', 'new']);
				expect(['package.json', 'package-lock.json'].map(file => readFileSync(join(dir, file)))).toEqual(before[app]);
				expect(installedBuild(dir, adapter)).toContain('local cut a1234567890b');
				expect(installedBuild(dir, extensions)).toContain('local cut a1234567890b');
				expect(fixtureBuilds(root, dir).every(build => build.includes('local cut a1234567890b'))).toBe(true);
				// Byte-identical npm ci removes .siblings.json; keepSiblingCuts restores it without reinstalling.
				unlinkSync(join(modules, '.siblings.json'));
				expect(installedBuild(dir, adapter)).not.toContain('local cut a1234567890b');
				expect(keepSiblingCuts(root, app, flags)).toBe(true);
				expect(installedBuild(dir, adapter)).toContain('local cut a1234567890b');
				expect(installedBuild(dir, extensions)).toContain('local cut a1234567890b');
				// Lifecycle passes both selected cut tarballs alongside the packed package.
				const lifeCuts = resolveLifecycleCuts(root, dir);
				expect(lifecycleInstallArgs('npm', 'realtime.tgz', lifeCuts)).toEqual([
					'npm', 'install', '--no-audit', '--no-fund', 'realtime.tgz', cuts[adapter].tarball, cuts[extensions].tarball
				]);
				// Smoke skips npm ci when the fixture already holds the cuts.
				const ciCalls = [];
				const smokeBuilds = prepareSmokeFixture(root, app, args => ciCalls.push(args), modes);
				expect(ciCalls).toEqual([]);
				expect(smokeBuilds.every(build => build.includes('local cut a1234567890b'))).toBe(true);
				// Smoke runs npm ci when node_modules is absent, then restores the sibling cuts.
				rmSync(modules, { recursive: true, force: true });
				const freshCalls = [];
				prepareSmokeFixture(root, app, args => { freshCalls.push(args); npm(dir, 'ci', ...flags); }, modes);
				expect(freshCalls).toEqual([['ci', '--prefix', app]]);
				expect([installed(adapter), installed(extensions)]).toEqual(['new', 'new']);
				expect(installedBuild(dir, adapter)).toContain('local cut a1234567890b');
				expect(installedBuild(dir, extensions)).toContain('local cut a1234567890b');
				// Single-cut --only selection still checks and keeps only the selected package.
				json(join(root, 'node_modules', '.siblings.json'), { [extensions]: cuts[extensions] });
				expect(selectedCuts(root, dir)).toEqual([{ name: extensions, ...cuts[extensions] }]);
				writeFileSync(join(modules, extensions, 'index.js'), 'old');
				expect(() => fixtureBuilds(root, dir)).toThrow(/root svelte-adapter-uws-extensions cut/);
				expect(keepSiblingCuts(root, app, flags)).toBe(true);
				expect(installed(extensions)).toBe('new');
				expect(installedBuild(dir, extensions)).toContain('local cut a1234567890b');
				// Without any root sibling selection, smoke runs npm ci unchanged.
				unlinkSync(join(root, 'node_modules', '.siblings.json'));
				expect(keepSiblingCuts(root, app, flags)).toBe(false);
				expect(selectedCuts(root, dir)).toEqual([]);
				const plainCalls = [];
				prepareSmokeFixture(root, app, args => { plainCalls.push(args); npm(dir, 'ci', ...flags); }, modes);
				expect(plainCalls).toEqual([['ci', '--prefix', app]]);
				expect([installed(adapter), installed(extensions)]).toEqual(['old', 'old']);
				json(join(root, 'node_modules', '.siblings.json'), cuts);
				expect(keepSiblingCuts(root, app, flags)).toBe(true);
			}
		}
		// While the cut archive still exists on disk, identical stale bytes in both
		// root and fixture must be rejected rather than accepted as "no verified cut".
		for (const [app, flags] of [['packed', ['--install-links']], ['linked', []]]) {
			const dir = join(root, app);
			const rootFile = join(root, 'node_modules', adapter, 'index.js');
			const appFile = join(dir, 'node_modules', adapter, 'index.js');
			const prevRoot = readFileSync(rootFile);
			const prevApp = readFileSync(appFile);
			writeFileSync(rootFile, 'old');
			writeFileSync(appFile, 'old');
			expect(() => matrixAdapter(root, dir)).toThrow(/root adapter cut/);
			expect(() => fixtureBuilds(root, dir)).toThrow(/root adapter cut/);
			expect(() => keepSiblingCuts(root, app, flags)).toThrow(/root adapter cut/);
			expect(() => resolveLifecycleCuts(root, dir)).toThrow(/root adapter cut/);
			expect(() => prepareSmokeFixture(root, app, () => {}, modes)).toThrow(/root adapter cut/);
			writeFileSync(rootFile, prevRoot);
			writeFileSync(appFile, prevApp);
		}
		// The shared packer may prune the archive while the root still
		// runs the selected build. A fresh npm ci installed older bytes.
		unlinkSync(cuts[adapter].tarball);
		const dir = join(root, 'packed');
		expect(() => matrixAdapter(root, dir)).toThrow(/root adapter cut/);
		expect(() => keepSiblingCuts(root, 'packed', ['--install-links'])).toThrow(/archive for svelte-adapter-uws is missing/);
		// Partial mismatch: adapter matches root but its archive was pruned while extensions mismatches.
		writeFileSync(join(root, 'linked', 'node_modules', extensions, 'index.js'), 'old');
		expect(() => keepSiblingCuts(root, 'linked', [])).toThrow(/archive for svelte-adapter-uws is missing/);
		// Matching fixture skips reinstall completely, so pruned archive does not fail keepSiblingCuts.
		writeFileSync(join(root, 'linked', 'node_modules', extensions, 'index.js'), 'new');
		expect(keepSiblingCuts(root, 'linked', [])).toBe(true);
		// Lifecycle needs the archive to install into its fresh copy and names the missing package.
		expect(() => resolveLifecycleCuts(root, join(root, 'linked'))).toThrow(/archive for svelte-adapter-uws is missing/);
		writeFileSync(join(dir, 'node_modules', adapter, 'index.js'), 'new');
		expect(matrixAdapter(root, dir)).toContain('no verified cut');
		// npm hoists ordinary dependencies, but bundled files belong to
		// the package and can change without an adapter version change.
		for (const app of [root, dir]) {
			const pkg = join(app, 'node_modules', adapter);
			json(join(pkg, 'package.json'), { name: adapter, version, bundleDependencies: ['native'] });
			const native = join(pkg, 'node_modules', 'native');
			mkdirSync(native, { recursive: true });
			writeFileSync(join(native, 'index.js'), 'new');
		}
		expect(matrixAdapter(root, dir)).toContain('no verified cut');
		const binding = join(dir, 'node_modules', adapter, 'node_modules', 'native', 'index.js');
		writeFileSync(binding, 'old');
		expect(() => matrixAdapter(root, dir)).toThrow(/root adapter cut/);
		writeFileSync(binding, 'new');
		writeFileSync(join(dir, 'node_modules', adapter, 'extra.js'), 'old');
		expect(() => matrixAdapter(root, dir)).toThrow(/root adapter cut/);
	} finally {
		vi.unstubAllEnvs();
		removeFixture(root, 'realtime-siblings-');
	}
}, PROCESS_TEST_TIMEOUT);

it('recognizes a cut only when every installed file is the archived one', () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-cut-files-'));
	try {
		const source = join(root, 'package');
		mkdirSync(join(source, 'src'), { recursive: true });
		writeFileSync(join(source, 'src/first.js'), 'export const a = 1;\n');
		writeFileSync(join(source, 'src/second.js'), 'export const b = 2;\n');
		const cut = { version, commit: 'a1234567890b', tarball: pack(root, adapter, 'new') };
		const installed = join(root, 'node_modules', adapter);
		const install = () => {
			rmSync(installed, { recursive: true, force: true });
			mkdirSync(join(root, 'node_modules'), { recursive: true });
			cpSync(source, installed, { recursive: true });
		};
		install();
		writeFileSync(join(root, 'node_modules/.siblings.json'), JSON.stringify({ [adapter]: cut }));
		expect(installedCut(root)).toEqual(cut);

		// npm may put dependencies below the package.
		mkdirSync(join(installed, 'node_modules/dep'), { recursive: true });
		writeFileSync(join(installed, 'node_modules/dep/index.js'), '');
		expect(installedCut(root)).toEqual(cut);

		writeFileSync(join(installed, 'src/stale.js'), '');
		expect(installedCut(root)).toBeNull();

		install();
		writeFileSync(join(installed, 'src/first.js'), 'export const a = 1;');
		writeFileSync(join(installed, 'src/second.js'), '\nexport const b = 2;\n');
		expect(installedCut(root)).toBeNull();

		install();
		rmSync(join(installed, 'src/second.js'));
		expect(installedCut(root)).toBeNull();

		install();
		expect(installedCut(root)).toEqual(cut);
		writeFileSync(cut.tarball, 'not an archive');
		expect(installedCut(root)).toBeNull();
	} finally {
		removeFixture(root, 'realtime-cut-files-');
	}
}, PROCESS_TEST_TIMEOUT);

it('reads long and accented paths from an npm archive', () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-cut-paths-'));
	try {
		const installed = join(root, 'node_modules', adapter);
		// The header has a field for long folders; a long name takes an extra entry.
		const folder = 'src/' + 'deep/'.repeat(16), long = 'n'.repeat(101) + '.js';
		mkdirSync(join(installed, folder), { recursive: true });
		writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: adapter, version }));
		writeFileSync(join(installed, folder, 'a-file-in-a-deep-folder.js'), 'export const a = 1;\n');
		writeFileSync(join(installed, long), 'export const a = 1;\n');
		writeFileSync(join(installed, 'src/l\u00e4nge.js'), 'export const b = 2;\n');
		const [packed] = JSON.parse(execFileSync(process.execPath, [
			resolveNpmCli(), 'pack', '--ignore-scripts', '--json', '--pack-destination', root
		], { cwd: installed, encoding: 'utf8' }));
		const cut = { version, commit: 'a1234567890b', tarball: join(root, packed.filename) };
		writeFileSync(join(root, 'node_modules/.siblings.json'), JSON.stringify({ [adapter]: cut }));
		expect(installedCut(root)).toEqual(cut);
		writeFileSync(join(installed, long), 'export const a = 2;\n');
		expect(installedCut(root)).toBeNull();
	} finally {
		removeFixture(root, 'realtime-cut-paths-');
	}
}, PROCESS_TEST_TIMEOUT);

it('includes all five ecosystem packages in dependency order in FAMILY', () => {
	expect(FAMILY).toEqual([
		'svelte-adapter-uws',
		'svelte-adapter-ws',
		'svelte-adapter-bunserve',
		'svelte-adapter-uws-extensions',
		'svelte-realtime'
	]);
	const root = mkdtempSync(join(tmpdir(), 'realtime-siblings-family-'));
	try {
		writeFileSync(join(root, 'package.json'), JSON.stringify({
			name: 'consumer-app',
			dependencies: {
				'svelte-realtime': '0.6.0',
				'svelte-adapter-bunserve': '0.0.4',
				'svelte-adapter-ws': '0.0.2',
				'svelte-adapter-uws-extensions': '0.6.0',
				'svelte-adapter-uws': '0.6.0'
			}
		}));
		expect(siblingsOf(root).names).toEqual(FAMILY);
	} finally {
		removeFixture(root, 'realtime-siblings-family-');
	}
});

it('quotes Windows cmd arguments safely, rejects newlines, and validates merged sibling records', () => {
	expect(quoteCmdArg('plain')).toBe('plain');
	expect(quoteCmdArg('a b')).toBe('"a b"');
	expect(quoteCmdArg('100%PATH%')).toBe('"100"^%"PATH"^%""');
	expect(quoteCmdArg('say "hi"')).toBe('"say ""hi"""');
	expect(quoteCmdArg('C:\\dir\\')).toBe('C:\\dir\\');
	expect(quoteCmdArg('C:\\my dir\\')).toBe('"C:\\my dir\\\\"');
	expect(() => quoteCmdArg('bad\narg')).toThrow(/line break/);
	expect(() => quoteCmdArg('bad\rarg')).toThrow(/line break/);
	expect(windowsNpmCommand(['pack', 'a b'])).toBe('"npm.cmd pack "a b""');

	const root = mkdtempSync(join(tmpdir(), 'realtime-siblings-merge-'));
	try {
		const mod = (name) => join(root, 'node_modules', name);
		mkdirSync(mod('svelte-adapter-ws'), { recursive: true });
		mkdirSync(mod('svelte-adapter-bunserve'), { recursive: true });
		writeFileSync(join(mod('svelte-adapter-ws'), 'package.json'), JSON.stringify({ name: 'svelte-adapter-ws', version: '0.0.2' }));
		writeFileSync(join(mod('svelte-adapter-bunserve'), 'package.json'), JSON.stringify({ name: 'svelte-adapter-bunserve', version: '0.0.5' }));
		writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'escape', version: '9.9.9' }));
		writeFileSync(join(root, 'node_modules', '.siblings.json'), JSON.stringify({
			'svelte-adapter-ws': { version: '0.0.2', commit: '111111111111', tarball: 'ws.tgz' },
			'svelte-adapter-bunserve': { version: '0.0.4', commit: '222222222222', tarball: 'bun-stale.tgz' },
			'svelte-adapter-uws': { version: '0.6.0' },
			'..': { version: '9.9.9', commit: '333333333333', tarball: 'escape.tgz' }
		}));
		const merged = mergeSiblingsRecord(root, [
			{ name: 'svelte-adapter-bunserve', version: '0.0.5', commit: '444444444444', file: 'bun-new.tgz' }
		]);
		expect(merged).toEqual({
			'svelte-adapter-ws': { version: '0.0.2', commit: '111111111111', tarball: 'ws.tgz' },
			'svelte-adapter-bunserve': { version: '0.0.5', commit: '444444444444', tarball: 'bun-new.tgz' }
		});
		const fixture = join(root, 'app');
		mkdirSync(fixture);
		writeFileSync(join(fixture, 'package.json'), JSON.stringify({
			name: 'app',
			dependencies: { 'svelte-adapter-ws': '0.0.2', 'svelte-adapter-bunserve': '0.0.5' }
		}));
		writeFileSync(join(root, 'node_modules', '.siblings.json'), JSON.stringify(merged));
		expect(selectedCuts(root, fixture)).toEqual([
			{ name: 'svelte-adapter-ws', version: '0.0.2', commit: '111111111111', tarball: 'ws.tgz' },
			{ name: 'svelte-adapter-bunserve', version: '0.0.5', commit: '444444444444', tarball: 'bun-new.tgz' }
		]);
	} finally {
		removeFixture(root, 'realtime-siblings-merge-');
	}
});
