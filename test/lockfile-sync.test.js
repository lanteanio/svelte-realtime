import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import semver from 'semver';
import { execFileSync, PROCESS_TEST_TIMEOUT, removeFixture } from './process-fixtures.js';
import { checkLockSync, committedLocks, installModes, npmCli, readWorkflows, validateInstallModes, workflowInstalls } from '../scripts/check-lockfiles.js';

const npm = npmCli();

function project() {
	const directory = mkdtempSync(join(tmpdir(), 'lockfile-sync-'));
	mkdirSync(join(directory, 'local'));
	mkdirSync(join(directory, 'app'));
	writeFileSync(join(directory, 'local', 'package.json'), JSON.stringify({ name: 'local-dep', version: '1.0.0' }));
	writeFileSync(join(directory, 'app', 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: { 'local-dep': 'file:../local' } }));
	return directory;
}

function writeLock(app, ...flags) {
	execFileSync(process.execPath, [npm, 'install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', app, ...flags], { cwd: app, stdio: 'pipe' });
}

describe('committed lockfile sync guard', () => {
	function packages(dir) {
		return JSON.parse(readFileSync(join(import.meta.dirname, '..', dir, 'package-lock.json'), 'utf8')).packages;
	}

	it('keeps the semver development range and lock above the affected releases', () => {
		const root = packages('.');
		const range = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).devDependencies.semver;
		expect(root[''].devDependencies.semver).toBe(range);
		expect(packages('test/fixture')['../..'].devDependencies.semver).toBe(range);
		expect(semver.subset(range, '>=7.8.6'), range).toBe(true);
		expect(semver.satisfies(root['node_modules/semver'].version, range)).toBe(true);
	});

	it.each(['.', 'test/fixtures/svelte4'])('locks a Node 26 browser installer in %s', dir => {
		const lock = packages(dir);
		const version = lock['node_modules/@playwright/test'].version;
		expect(semver.gte(version, '1.66.1'), version).toBe(true);
		expect(lock[''].devDependencies['@playwright/test']).toBe(version);
		expect(lock['node_modules/playwright'].version).toBe(version);
		expect(lock['node_modules/playwright-core'].version).toBe(version);
	});

	it('matches the Svelte 4 Playwright version to the root browser installer', () => {
		const root = packages('.');
		const svelte4 = packages('test/fixtures/svelte4');
		expect(svelte4['node_modules/@playwright/test'].version).toBe(root['node_modules/@playwright/test'].version);
	});

	it.each(['.', 'test/fixture', 'test/fixtures/kit3'])('resolves Kit 3 with its required cookie API and Vite 8 in %s', dir => {
		const lock = packages(dir);
		const kit = lock['node_modules/@sveltejs/kit'];
		const cookie = lock['node_modules/@sveltejs/kit/node_modules/cookie'] ?? lock['node_modules/cookie'];
		expect(semver.major(kit.version)).toBe(3);
		expect(semver.satisfies(cookie.version, kit.dependencies.cookie), cookie.version).toBe(true);
		const vite = lock['node_modules/vite'].version;
		expect(semver.satisfies(vite, '^8.3.7'), vite).toBe(true);
	});

	it.each(['test/fixture', 'test/fixtures/kit3'])('keeps the direct Vite range above affected releases in %s', dir => {
		const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', dir, 'package.json'), 'utf8'));
		const range = manifest.devDependencies.vite;
		expect(semver.subset(range, '>=8.3.7 <9'), range).toBe(true);
		expect(packages(dir)[''].devDependencies.vite).toBe(range);
		expect(semver.subset('^8.1.5', '>=8.3.7 <9')).toBe(false);
	});

	it.each(['test/fixtures/kit2-vite5', 'test/fixtures/svelte4'])('keeps Kit 2 and Vite 5 with updated esbuild in %s', dir => {
		const lock = packages(dir);
		expect(semver.major(lock['node_modules/@sveltejs/kit'].version)).toBe(2);
		expect(semver.major(lock['node_modules/vite'].version)).toBe(5);
		const esbuild = lock['node_modules/vite/node_modules/esbuild'] ?? lock['node_modules/esbuild'];
		expect(semver.gte(esbuild.version, '0.25.12'), esbuild.version).toBe(true);
	});

	it('runs Vitest 2 with a patched worker pool in the Vite 5 fixture', () => {
		const lock = packages('test/fixtures/kit2-vite5');
		expect(semver.major(lock['node_modules/vitest'].version)).toBe(2);
		const pool = lock['node_modules/vitest/node_modules/tinypool'] ?? lock['node_modules/tinypool'];
		expect(semver.gte(pool.version, '2.1.2'), pool.version).toBe(true);
	});

	it('registers every committed lock and matches the npm ci flags CI uses', () => {
		const locks = committedLocks();
		const installs = workflowInstalls(readWorkflows());
		expect(locks).toEqual(Object.keys(installModes).sort());
		expect(() => validateInstallModes(locks, installs)).not.toThrow();
		expect(installs.filter((install) => install.dir === 'test/fixture').length).toBeGreaterThan(0);
		expect(() => validateInstallModes([...locks, 'test/fixtures/new'], installs)).toThrow(/test\/fixtures\/new\/package-lock\.json has no install mode/);
		const linked = installs.map((install) => install.dir === 'test/fixtures/svelte4' ? { ...install, flags: [] } : install);
		expect(() => validateInstallModes(locks, linked)).toThrow(/svelte4/);
		const packed = installs.map((install) => install.dir === 'test/fixture' ? { ...install, flags: ['--install-links'] } : install);
		expect(() => validateInstallModes(locks, packed)).toThrow(/runs npm ci --install-links in test\/fixture/);
	});

	it('reads the directory and flags of prefixed, multi-line and working-directory installs', () => {
		const installs = workflowInstalls({
			'a.yml': { jobs: {
				one: { steps: [{ run: 'npm ci\nnpm ci --prefix test/fixture' }, { run: 'npm cit' }] },
				two: { defaults: { run: { 'working-directory': 'test/fixtures/svelte4' } }, steps: [{ run: 'npm ci --install-links' }] }
			} }
		});
		expect(installs).toEqual([
			{ workflow: 'a.yml', job: 'one', dir: '.', flags: [] },
			{ workflow: 'a.yml', job: 'one', dir: 'test/fixture', flags: [] },
			{ workflow: 'a.yml', job: 'two', dir: 'test/fixtures/svelte4', flags: ['--install-links'] }
		]);
	});

	it('rejects a lock written in the other install mode and a manifest the lock does not cover', () => {
		const directory = project();
		const app = join(directory, 'app');
		try {
			writeLock(app);
			expect(() => checkLockSync(app, [], { npm })).not.toThrow();

			writeLock(app, '--install-links');
			vi.stubEnv('npm_config_loglevel', 'silent');
			try {
				expect(() => checkLockSync(app, ['--install-links'], { npm })).not.toThrow();
				expect(() => checkLockSync(app, [], { npm, label: 'app' })).toThrow(/app\/package-lock\.json is out of sync[\s\S]*Missing: local-dep@1\.0\.0 from lock file/);
			} finally {
				vi.unstubAllEnvs();
			}

			const local = join(directory, 'local', 'package.json');
			writeFileSync(local, JSON.stringify({ name: 'local-dep', version: '1.0.1' }));
			expect(() => checkLockSync(app, ['--install-links'], { npm, label: 'app' })).toThrow(
				/app\/package-lock\.json records stale manifest data[\s\S]*node_modules\/local-dep records version 1\.0\.0 but file:\.\.\/local is 1\.0\.1[\s\S]*npm install --package-lock-only --install-links --ignore-scripts inside app/
			);
			writeFileSync(local, JSON.stringify({ name: 'local-dep', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }));
			expect(() => checkLockSync(app, ['--install-links'], { npm })).toThrow(/records stale dependencies of file:\.\.\/local/);
			writeFileSync(local, JSON.stringify({ name: 'local-dep', version: '1.0.0' }));
			expect(() => checkLockSync(app, ['--install-links'], { npm })).not.toThrow();

			const appManifest = join(app, 'package.json');
			const unversioned = readFileSync(appManifest, 'utf8');
			writeFileSync(appManifest, JSON.stringify({ ...JSON.parse(unversioned), version: '2.0.0' }));
			expect(() => checkLockSync(app, ['--install-links'], { npm })).toThrow(/its root package records version undefined but package\.json has 2\.0\.0/);
			writeFileSync(appManifest, unversioned);

			const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
			manifest.dependencies['second-dep'] = 'file:../local';
			writeFileSync(join(app, 'package.json'), JSON.stringify(manifest));
			expect(() => checkLockSync(app, ['--install-links'], { npm })).toThrow(/Missing: second-dep@1\.0\.0 from lock file/);

			delete manifest.dependencies['second-dep'];
			manifest.dependencies['left-pad'] = '^1.3.0';
			writeFileSync(join(app, 'package.json'), JSON.stringify(manifest));
			const emptyCache = '--cache=' + join(directory, 'empty-cache');
			expect(() => checkLockSync(app, ['--install-links', emptyCache], { npm })).toThrow(/not in the lock, so npm needed the registry: \S*left-pad/);
		} finally {
			removeFixture(directory, 'lockfile-sync-');
		}
	}, PROCESS_TEST_TIMEOUT);

	it('rejects a linked lock whose link target entry trails the linked package', () => {
		const directory = project();
		const app = join(directory, 'app');
		const local = join(directory, 'local', 'package.json');
		try {
			writeLock(app);
			const lock = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8'));
			expect(lock.packages['node_modules/local-dep']).toMatchObject({ resolved: '../local', link: true });
			expect(lock.packages['../local']).toMatchObject({ version: '1.0.0' });
			expect(() => checkLockSync(app, [], { npm })).not.toThrow();

			writeFileSync(local, JSON.stringify({ name: 'local-dep', version: '1.0.1' }));
			expect(() => checkLockSync(app, [], { npm, label: 'app' })).toThrow(
				/app\/package-lock\.json records stale manifest data[\s\S]*\.\.\/local records version 1\.0\.0 but \.\.\/local is 1\.0\.1[\s\S]*npm install --package-lock-only --ignore-scripts inside app/
			);
			writeFileSync(local, JSON.stringify({ name: 'local-dep', version: '1.0.0', devDependencies: { 'left-pad': '^1.3.0' } }));
			expect(() => checkLockSync(app, [], { npm })).toThrow(/\.\.\/local records stale devDependencies of \.\.\/local/);
			writeFileSync(local, JSON.stringify({ name: 'local-dep', version: '1.0.0' }));
			expect(() => checkLockSync(app, [], { npm })).not.toThrow();
		} finally {
			removeFixture(directory, 'lockfile-sync-');
		}
	}, PROCESS_TEST_TIMEOUT);
});
