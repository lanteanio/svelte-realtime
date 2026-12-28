import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { readSupport, redisUrlKey, supportMatrices, validateSupport, combinationId } from '../scripts/check-ci-support.js';
import { resolvePeerVersions } from '../scripts/run-peer-compat.js';

const input = readSupport();

describe('Redis coverage', () => {
	it('rejects a disabled Redis step or a missing connection to the service', () => {
		const changed = structuredClone(input);
		const step = changed.workflow.jobs.onboarding.steps.find(step => step.run === 'npm run test:redis');
		step['continue-on-error'] = true;
		expect(() => validateSupport(changed)).toThrow(/unconditional CI command/);
		delete step['continue-on-error'];
		delete step.env[redisUrlKey];
		expect(() => validateSupport(changed)).toThrow(/onboarding service/);
		expect(input.pkg.scripts['test:redis']).toBe('node scripts/test-redis.js');
	});

	it('requires the URL and runs even newly added, nested Redis suites', async () => {
		const cwd = mkdtempSync(join(tmpdir(), 'redis-suites-'));
		const run = url => {
			const env = { ...process.env };
			delete env[redisUrlKey];
			if (url !== undefined) env[redisUrlKey] = url;
			return spawnSync(process.execPath, [resolve('scripts/test-redis.js')], { cwd, env, encoding: 'utf8' });
		};
		try {
			execFileSync('git', ['init', '-q'], { cwd });
			mkdirSync(join(cwd, 'test/nested'), { recursive: true });
			writeFileSync(join(cwd, 'test/other.test.js'), 'throw Error("unrelated suite")');
			for (const url of [undefined, '   ']) {
				const missing = run(url);
				expect(missing.status).toBe(1);
				expect(missing.stderr).toContain(redisUrlKey + ' is required');
			}
			const url = 'redis://127.0.0.1:6379';
			const empty = run(url);
			expect(empty.status).toBe(1);
			expect(empty.stderr).not.toContain('unrelated suite');
			writeFileSync(join(cwd, 'test/nested/new suite.test.js'),
				'if (process.env.' + redisUrlKey + ') throw Error("selected new suite")');
			const failure = run(url);
			expect(failure.status).toBe(1);
			expect(failure.stderr).toContain('selected new suite');
			expect(failure.stderr).not.toContain('unrelated suite');
		} finally {
			// A Vitest worker can still hold its working directory briefly on Windows.
			await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 15000);
});

describe('runtime coverage', () => {
	it('keeps the full peer product on development pushes, nightly and manual runs', () => {
		const changed = structuredClone(input);
		changed.workflow.jobs.peers.if = false;
		expect(() => validateSupport(changed)).toThrow(/execution condition/);
	});
	it('rejects peer coverage that never automatically runs on the development branch', () => {
		const changed = structuredClone(input);
		changed.workflow.jobs.peers.if = "${{ github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}";
		expect(() => validateSupport(changed)).toThrow(/execution condition/);
	});
	it.each(['kit2-svelte5-vite5', 'kit2-svelte5-vite8'])('rejects removing compatible combination %s', id => {
		const changed = structuredClone(input);
		changed.table.combinations = changed.table.combinations.filter(row => 'kit' + row.kit + '-svelte' + row.svelte + '-vite' + row.vite !== id);
		expect(() => validateSupport(changed)).toThrow(/combination/);
	});
	it('requires runtime combinations for every supported adapter major', () => {
		const changed = structuredClone(input);
		changed.pkg.peerDependencies['svelte-adapter-uws'] += ' || ^1.0.0';
		changed.table.peers['svelte-adapter-uws'].lines.push({ major: 1 });
		expect(() => validateSupport(changed)).toThrow(/adapter/);
	});
	it('covers the configured runtime and peer product independently of the calendar', () => {
		const { table } = input;
		const matrices = validateSupport(input);
		const runtimes = table.node.lines.map(row => ({ node: row.major + '.x' }));
		expect(matrices.node.include).toEqual([{ node: table.node.baseline }, ...runtimes]);
		const rows = new Set(matrices.peers.include.map(row => [row.node, row.combination, row.target, row.edge].join('/')));
		expect(rows.size).toBe(matrices.peers.include.length);
		for (const { node } of runtimes) {
			for (const row of table.combinations) {
				for (const target of ['kit', 'svelte', 'vite', 'adapter']) {
					for (const edge of ['floor', 'latest']) expect(rows.delete([node, combinationId(row), target, edge].join('/'))).toBe(true);
				}
			}
		}
		expect(rows.size).toBe(0);
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date('2100-01-01'));
			expect(validateSupport(input)).toEqual(matrices);
		} finally { vi.useRealTimers(); }
	});
	it('follows the package engine range and refuses an incompatible baseline', () => {
		const changed = structuredClone(input);
		changed.pkg.engines.node = '>=24';
		changed.table.node = { baseline: '22.0.0', lines: [{ major: 22 }, { major: 24 }, { major: 27 }] };
		expect(() => supportMatrices(changed)).toThrow(/engines.node/);
		changed.table.node.baseline = '24.0.0';
		expect(validateSupport(changed).node.include).toEqual([{ node: '24.0.0' }, { node: '24.x' }, { node: '27.x' }]);
	});
	it('requires the producer to publish the tested matrix to both workflows', () => {
		for (const name of ['workflow', 'chaos']) {
			const changed = structuredClone(input);
			changed[name].jobs.support.steps.find(step => step.run?.includes('--github-output')).if = false;
			expect(() => validateSupport(changed)).toThrow(/unconditional/);
		}
	});
	it.each(['verify', 'smoke', 'kit', 'peers'])('refuses a missing or disconnected %s job', name => {
		const changed = structuredClone(input);
		delete changed.workflow.jobs[name];
		expect(() => validateSupport(changed)).toThrow();
		changed.workflow.jobs[name] = structuredClone(input.workflow.jobs[name]);
		changed.workflow.jobs[name].strategy.matrix = { node: ['22.x'] };
		expect(() => validateSupport(changed)).toThrow(/support table/);
	});
	it('refuses skipped runtime suites and a recovery job on one pinned runtime', () => {
		const changed = structuredClone(input);
		changed.workflow.jobs.verify.steps.find(step => step.run === 'npm run verify:pr').if = false;
		expect(() => validateSupport(changed)).toThrow(/unconditional/);
		const recovery = structuredClone(input);
		recovery.chaos.jobs['recovery-chaos'].steps.find(step => step.uses?.startsWith('actions/setup-node@')).with['node-version'] = '22';
		expect(() => validateSupport(recovery)).toThrow(/matrix Node/);
		const browser = structuredClone(input);
		browser.workflow.jobs.verify.steps = browser.workflow.jobs.verify.steps.filter(step => step.run !== 'npm run verify:browser');
		expect(() => validateSupport(browser)).toThrow(/verify:browser/);
	});
	it.each(['browsers', 'edge', 'safari'])('refuses a missing, skipped or tolerated %s job', name => {
		for (const change of [
			jobs => { delete jobs[name]; },
			jobs => { jobs[name].if = false; },
			jobs => { jobs[name]['continue-on-error'] = true; },
			jobs => { jobs[name].steps.pop(); }
		]) {
			const changed = structuredClone(input);
			change(changed.workflow.jobs);
			expect(() => validateSupport(changed)).toThrow(/Firefox and WebKit|Browser CI job|CI command/);
		}
	});
	it('refuses a browser job that tests another browser than it names', () => {
		const matrix = structuredClone(input);
		matrix.workflow.jobs.browsers.strategy.matrix.browser = ['firefox'];
		expect(() => validateSupport(matrix)).toThrow(/WebKit/);
		for (const name of ['browsers', 'edge']) {
			const changed = structuredClone(input);
			delete changed.workflow.jobs[name].steps.at(-1).env;
			expect(() => validateSupport(changed)).toThrow(/must select its browser/);
		}
	});
	it('rejects a newly supported peer major without a runtime combination', () => {
		const changed = structuredClone(input);
		changed.pkg.peerDependencies.svelte += ' || ^6.0.0';
		expect(() => validateSupport(changed)).toThrow(/supported majors/);
		changed.table.peers.svelte.lines.push({ major: 6 });
		expect(() => validateSupport(changed)).toThrow(/no compatible CI combination/);
	});
	it('rejects missing Vite coverage', () => {
		const changed = structuredClone(input);
		changed.table.combinations = changed.table.combinations.filter(row => row.vite !== 7);
		expect(() => validateSupport(changed)).toThrow(/vite has no compatible CI combination/i);
	});
});

// Keep the synthetic registry and its peer contract independent of package releases.
const consumer = { peerDependencies: {
	'@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0', vite: '>=5.0.0', 'svelte-adapter-uws': '^0.8.0-next.2'
} };
const metadata = Object.fromEntries([
	['@sveltejs/kit', [
		{ version: '2.0.0', peerDependencies: { svelte: '^4.0.9', vite: '^5.0.3', '@sveltejs/vite-plugin-svelte': '^3.0.0' } },
		{ version: '2.70.3', peerDependencies: { svelte: '^4.0.0 || ^5.0.0', vite: '^5.0.3 || ^6.0.0', '@sveltejs/vite-plugin-svelte': '^3.0.0 || ^5.0.0' } }
	]],
	['@sveltejs/vite-plugin-svelte', [
		{ version: '3.0.0', peerDependencies: { svelte: '^4.0.0', vite: '^5.0.0' } },
		{ version: '3.1.2', peerDependencies: { svelte: '^4.0.0', vite: '^5.0.0' } },
		{ version: '5.0.0', peerDependencies: { svelte: '^5.0.0', vite: '^6.0.0' } }
	]],
	['svelte', [{ version: '4.0.0' }, { version: '4.0.9' }, { version: '4.2.20' }, { version: '5.0.0' }]],
	['vite', [{ version: '5.0.0' }, { version: '5.0.3' }, { version: '5.4.21' }, { version: '6.0.0' }, { version: '6.4.5', engines: { node: '>=24' } }]],
	['svelte-adapter-uws', [{ version: '0.8.0-next.1' }, { version: '0.8.0-next.2' }, { version: '0.8.0-next.3' }, { version: '0.9.0' }]]
].map(([name, versions]) => [name, { versions: Object.fromEntries(versions.map(row => [row.version, row])) }]));

describe('peer version boundaries', () => {
	it('tests the actual Svelte floor with newer compatible Kit companions', () => {
		const versions = resolvePeerVersions({ kit: 2, svelte: 4, vite: 5, plugin: 3, adapter: 0 }, consumer, metadata, 'floor', '22.0.0', 'svelte');
		expect(versions.svelte).toBe('4.0.0');
		expect(versions['@sveltejs/kit']).toBe('2.70.3');
	});
	it.each([
		['kit', '@sveltejs/kit', '2.0.0'], ['svelte', 'svelte', '4.0.0'], ['vite', 'vite', '5.0.3'], ['adapter', 'svelte-adapter-uws', '0.8.0-next.2']
	])('tests the %s floor independently of companion floors', (target, name, expected) => {
		const versions = resolvePeerVersions({ kit: 2, svelte: 4, vite: 5, plugin: 3, adapter: 0 }, consumer, metadata, 'floor', '22.0.0', target);
		expect(versions[name]).toBe(expected);
	});
	it('uses the newest compatible adapter prerelease and excludes the next minor', () => {
		const versions = resolvePeerVersions({ kit: 2, svelte: 4, vite: 5, plugin: 3, adapter: 0 }, consumer, metadata, 'latest', '22.0.0', 'adapter');
		expect(versions.svelte).toBe('4.2.20');
		expect(versions.vite).toBe('5.4.21');
		expect(versions['svelte-adapter-uws']).toBe('0.8.0-next.3');
	});
	it('selects compatible frameworks and respects each runtime engine', () => {
		const row = { kit: 2, svelte: 5, vite: 6, plugin: 5, adapter: 0 };
		expect(resolvePeerVersions(row, consumer, metadata, 'floor', '22.0.0', 'kit')['@sveltejs/kit']).toBe('2.70.3');
		expect(resolvePeerVersions(row, consumer, metadata, 'latest', '22.0.0', 'vite').vite).toBe('6.0.0');
		expect(resolvePeerVersions(row, consumer, metadata, 'latest', '24.0.0', 'vite').vite).toBe('6.4.5');
	});
	it('fails a genuinely unsatisfiable graph instead of accepting npm peer overrides', () => {
		expect(() => resolvePeerVersions({ kit: 2, svelte: 4, vite: 6, plugin: 5, adapter: 0 }, consumer, metadata, 'floor', '22.0.0', 'kit')).toThrow(/No compatible published peer tuple/);
	});
});
