import { describe, it, expect } from 'vitest';
import { execFileSync, PROCESS_TEST_TIMEOUT } from './process-fixtures.js';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { readProfile, trackedArtifacts, validateProfile, validateWorkflow } from '../scripts/check-svelte-support.js';

const profile = readProfile();
const workflow = parse(readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8'));

describe('locked Svelte 4 compatibility profile', () => {
	it('pins the actual installed dependency tuple and current packed package', () => {
		expect(() => validateProfile(profile)).not.toThrow();
		const floating = structuredClone(profile);
		floating.pkg.dependencies.svelte = '^' + profile.pkg.dependencies.svelte;
		floating.lock.packages[''].dependencies.svelte = '^' + profile.pkg.dependencies.svelte;
		expect(() => validateProfile(floating)).toThrow(/exact version/);
		const mismatch = structuredClone(profile);
		mismatch.lock.packages['node_modules/svelte'].version = '5.0.0';
		expect(() => validateProfile(mismatch)).toThrow(/lock version drift/);
	});

	it('rejects stale local-package dependency metadata', () => {
		const stale = structuredClone(profile);
		stale.lock.packages['node_modules/svelte-realtime'].peerDependencies.svelte = '^5.0.0';
		expect(() => validateProfile(stale)).toThrow(/metadata drift/);
	});

	it('rejects a linked checkout or incompatible fixture engines', () => {
		const linked = structuredClone(profile);
		linked.lock.packages['node_modules/svelte-realtime'].link = true;
		expect(() => validateProfile(linked)).toThrow(/packed checkout/);
		const incompatible = structuredClone(profile);
		incompatible.pkg.engines.node = '1.x';
		expect(() => validateProfile(incompatible)).toThrow(/engines/);
	});

	it('requires native preflight before building and checks types, stores and real browsers', () => {
		const extra = structuredClone(workflow);
		extra.jobs.svelte4.steps.splice(2, 0, { run: 'node --version' });
		expect(() => validateWorkflow(extra)).not.toThrow();
		const skipped = structuredClone(workflow);
		skipped.jobs.svelte4.steps.find(step => step.run === 'npm run stores').if = false;
		expect(() => validateWorkflow(skipped)).toThrow(/npm run stores/);
		const missing = structuredClone(workflow);
		missing.jobs.svelte4.steps = missing.jobs.svelte4.steps.filter((step) => step.run !== 'npm run smoke');
		expect(() => validateWorkflow(missing)).toThrow(/Svelte 4 CI command/);
		const reversed = structuredClone(workflow);
		const steps = reversed.jobs.svelte4.steps;
		const preflight = steps.findIndex((step) => step.run === 'npm exec -- svelte-adapter-uws-preflight');
		const build = steps.findIndex((step) => step.run === 'npm run build');
		[steps[preflight], steps[build]] = [steps[build], steps[preflight]];
		expect(() => validateWorkflow(reversed)).toThrow(/Svelte 4 CI command/);
	});

	it('ignores generated directories at any fixture depth and catches force-added artifacts', () => {
		const directory = mkdtempSync(join(tmpdir(), 'svelte-support-'));
		const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		try {
			copyFileSync(new URL('../.gitignore', import.meta.url), join(directory, '.gitignore'));
			git('init', '--quiet');
			const artifacts = ['test/fixtures/svelte4/build/server/chunk.js', 'test/fixtures/another/nested/.svelte-kit/output/server.js', 'test/fixtures/svelte4/node_modules/pkg/index.js', 'test/fixtures/svelte4/src/live/$types.d.ts'];
			for (const path of artifacts) {
				mkdirSync(dirname(join(directory, path)), { recursive: true });
				writeFileSync(join(directory, path), 'export {};\n');
				expect(git('check-ignore', path).trim()).toBe(path);
			}
			expect(trackedArtifacts(directory)).toEqual([]);
			git('add', '--force', '--', ...artifacts);
			expect(trackedArtifacts(directory).sort()).toEqual(artifacts.sort());
		} finally {
			const target = resolve(directory);
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('svelte-support-')) throw new Error('Unsafe temporary repository cleanup');
			rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, PROCESS_TEST_TIMEOUT);
});
