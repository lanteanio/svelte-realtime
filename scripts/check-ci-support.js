#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import semver from 'semver';
import { parse } from 'yaml';
import { isScriptEntry } from './script-entry.js';

const root = fileURLToPath(new URL('../', import.meta.url));
export const redisUrlKey = 'REDIS_URL';
const load = (file) => JSON.parse(readFileSync(resolve(root, file), 'utf8'));
const matrixExpression = '${{ fromJSON(needs.support.outputs.node) }}';
const peersExpression = '${{ fromJSON(needs.support.outputs.peers) }}';
const peerSchedule = "${{ github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && github.ref == 'refs/heads/dev') }}";
const nightly = "${{ github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}";
const everyPush = "${{ github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}";
const majorRange = major => '>=' + major + '.0.0-0 <' + (major + 1) + '.0.0-0';
const intersects = (left, right) => semver.intersects(left, right, { includePrerelease: true });
export const targetPackages = { kit: '@sveltejs/kit', svelte: 'svelte', vite: 'vite', adapter: 'svelte-adapter-uws' };

export function readSupport() {
	return {
		table: load('docs/ci-support.v1.json'),
		pkg: load('package.json'),
		kits: ['kit2', 'kit3'].map(name => load('test/fixtures/' + name + '/package-lock.json').packages['node_modules/@sveltejs/kit']),
		adapters: [load('test/fixtures/kit3/package-lock.json').packages['node_modules/svelte-adapter-uws']],
		workflow: parse(readFileSync(resolve(root, '.github/workflows/verify.yml'), 'utf8')),
		chaos: parse(readFileSync(resolve(root, '.github/workflows/chaos-recovery.yml'), 'utf8'))
	};
}

export function combinationId(row) {
	return 'kit' + row.kit + '-svelte' + row.svelte + '-vite' + row.vite + '-adapter' + row.adapter;
}

export function supportMatrices({ table, pkg }) {
	assert.equal(table.schemaVersion, 1, 'Unsupported CI support schema');
	assert.equal(new Set(table.node.lines.map(row => row.major)).size, table.node.lines.length, 'Duplicate Node major');
	for (const line of table.node.lines) {
		assert.ok(Number.isInteger(line.major) && line.major > 0, 'Invalid Node major');
	}
	const lines = table.node.lines.filter(row => intersects(pkg.engines.node, majorRange(row.major)));
	assert.ok(lines.length, 'No configured Node major satisfies engines.node');
	const baseline = semver.valid(table.node.baseline);
	assert.ok(baseline && semver.satisfies(baseline, pkg.engines.node), 'Pinned Node baseline must satisfy engines.node');
	assert.ok(lines.some(row => row.major === semver.major(baseline)), 'Node baseline must belong to a configured major');
	const node = { include: [{ node: baseline }, ...lines.map(row => ({ node: row.major + '.x' }))] };
	const peers = { include: lines.flatMap(line => table.combinations.flatMap(row => Object.keys(targetPackages).flatMap(target => ['floor', 'latest'].map(edge => ({ node: line.major + '.x', combination: combinationId(row), target, edge }))))) };
	return { node, peers };
}

function expectedMajors(range, recorded) {
	const maximum = Math.max(...recorded, ...new semver.Range(range).set.flatMap(set => set.map(c => c.semver.major || 0)));
	return Array.from({ length: maximum + 1 }, (_, major) => major).filter(major => intersects(range, majorRange(major)));
}

export function compatibleCombinations({ table, kits, adapters }) {
	const rows = [];
	for (const kit of kits) for (const svelte of table.peers.svelte.lines) for (const vite of table.peers.vite.lines) for (const adapter of adapters) {
		const kitMajor = semver.major(kit.version);
		const adapterMajor = semver.major(adapter.version);
		if (!intersects(kit.peerDependencies.svelte, majorRange(svelte.major)) || !intersects(kit.peerDependencies.vite, majorRange(vite.major))) continue;
		if (!intersects(adapter.peerDependencies['@sveltejs/kit'], majorRange(kitMajor)) || !intersects(adapter.peerDependencies.svelte, majorRange(svelte.major))) continue;
		if (!table.plugins.some(plugin => semver.satisfies(plugin.version, kit.peerDependencies['@sveltejs/vite-plugin-svelte']) && intersects(plugin.svelte, majorRange(svelte.major)) && intersects(plugin.vite, majorRange(vite.major)))) continue;
		rows.push({ kit: kitMajor, svelte: svelte.major, vite: vite.major, adapter: adapterMajor });
	}
	return rows;
}

export function validatePeerCoverage(input) {
	const { table, pkg, kits, adapters } = input;
	const aliases = Object.fromEntries(Object.entries(targetPackages).map(([alias, name]) => [name, alias]));
	// The providers are alternatives on one adapter axis. The uWS fixture
	// exercises the peer version matrix; provider selection has its own tests.
	for (const name of ['svelte-adapter-uws', 'svelte-adapter-ws', 'svelte-adapter-bunserve']) {
		assert.ok(pkg.peerDependenciesMeta?.[name]?.optional, name + ' must be individually optional');
		aliases[name] = 'adapter';
	}
	for (const [name, range] of Object.entries(pkg.peerDependencies)) {
		const entry = table.peers[name];
		assert.ok(entry?.lines?.length, name + ' is missing from the support table');
		const actual = entry.lines.map(row => row.major).sort((a, b) => a - b);
		assert.deepEqual(actual, expectedMajors(range, actual), name + ' supported majors disagree with peerDependencies');
		assert.ok(aliases[name], name + ' needs an explicit peer matrix dimension');
		assert.deepEqual([...new Set(table.combinations.map(row => row[aliases[name]]))].sort((a, b) => a - b), actual, name + ' has no compatible CI combination');
	}
	assert.deepEqual([...new Set(adapters.map(adapter => semver.major(adapter.version)))].sort((a, b) => a - b), table.peers['svelte-adapter-uws'].lines.map(row => row.major).sort((a, b) => a - b), 'Every supported adapter major needs a fixture manifest');
	assert.deepEqual([...new Set(kits.map(kit => semver.major(kit.version)))].sort((a, b) => a - b), table.peers['@sveltejs/kit'].lines.map(row => row.major).sort((a, b) => a - b), 'Every supported Kit major needs a fixture manifest');
	const pluginMajors = table.plugins.map(plugin => semver.major(plugin.version)).sort((a, b) => a - b);
	assert.deepEqual(pluginMajors, [...new Set(kits.flatMap(kit => expectedMajors(kit.peerDependencies['@sveltejs/vite-plugin-svelte'], pluginMajors)))].sort((a, b) => a - b), 'Vite plugin majors disagree with the supported Kit peers');
	const viteMajors = table.peers.vite.lines.map(row => row.major).sort((a, b) => a - b);
	assert.deepEqual(viteMajors, [...new Set(kits.flatMap(kit => expectedMajors(kit.peerDependencies.vite, viteMajors)))].sort((a, b) => a - b), 'Vite majors disagree with the supported Kit peers');
	assert.deepEqual([...new Set(table.combinations.map(row => row.vite))].sort((a, b) => a - b), viteMajors, 'Vite has no compatible CI combination');
	assert.equal(new Set(table.combinations.map(combinationId)).size, table.combinations.length, 'Duplicate peer combination');
	assert.deepEqual(table.combinations.map(combinationId).sort(), compatibleCombinations(input).map(combinationId).sort(), 'CI combinations must cover the complete compatible peer product');
	for (const row of table.combinations) {
		for (const [name, field] of Object.entries(aliases)) assert.ok(table.peers[name].lines.some(line => line.major === row[field]), 'Unsupported ' + name + ' combination');
		assert.ok(Number.isInteger(row.plugin) && row.plugin > 0, 'A peer combination needs its compatible Vite plugin major');
		const kit = kits.find(kit => semver.major(kit.version) === row.kit);
		assert.ok(kit && intersects(kit.peerDependencies.svelte, majorRange(row.svelte)) && intersects(kit.peerDependencies.vite, majorRange(row.vite)), 'Combination is outside the Kit peer ranges');
		const plugin = table.plugins.find(plugin => semver.major(plugin.version) === row.plugin);
		assert.ok(plugin && semver.satisfies(plugin.version, kit.peerDependencies['@sveltejs/vite-plugin-svelte']) && intersects(plugin.svelte, majorRange(row.svelte)) && intersects(plugin.vite, majorRange(row.vite)), 'Combination uses an incompatible Vite plugin');
	}
}

function requiredCommand(job, command) {
	const step = job?.steps?.find(step => step.run === command);
	assert.ok(step && !Object.hasOwn(step, 'if') && !Object.hasOwn(step, 'continue-on-error'), 'Missing unconditional CI command: ' + command);
	return step;
}

function browserJob(job, condition, commands, browser) {
	assert.ok(job && !Object.hasOwn(job, 'continue-on-error'), 'Browser CI job must fail on errors');
	assert.equal(job.if, condition, 'Browser CI job has an unexpected execution condition');
	for (const command of commands) assert.equal(requiredCommand(job, command).env?.E2E_BROWSER, browser, command + ' must select its browser');
}

function runtimeJob(job, expression = matrixExpression, condition) {
	assert.ok(job && !Object.hasOwn(job, 'continue-on-error'), 'Runtime CI job must fail on errors');
	assert.equal(job.if, condition, 'Runtime CI job has an unexpected execution condition');
	assert.equal(job.needs, 'support', 'Runtime CI must depend on the support table');
	assert.equal(job.strategy?.matrix, expression, 'CI matrix must come from the support table');
	assert.equal(job.strategy?.['fail-fast'], false, 'All runtime results must be retained');
	const setup = job.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
	assert.equal(setup?.with?.['node-version'], '${{ matrix.node }}', 'Runtime CI must use its matrix Node');
	assert.ok(!Object.hasOwn(setup, 'if') && !Object.hasOwn(setup, 'continue-on-error'), 'Runtime selection must be unconditional');
}

export function validateSupport(input) {
	const matrices = supportMatrices(input);
	validatePeerCoverage(input);
	const { workflow, chaos } = input;
	assert.ok(workflow.on.pull_request !== undefined && workflow.on.push?.branches.includes('dev') && workflow.on.schedule?.length, 'Support checks must run on PRs, dev and a schedule');
	for (const flow of [workflow, chaos]) {
		const producer = flow.jobs.support;
		assert.ok(producer && !Object.hasOwn(producer, 'if') && !Object.hasOwn(producer, 'continue-on-error'), 'Support matrix producer must run unconditionally');
		requiredCommand(producer, 'npm ci');
		requiredCommand(producer, 'node scripts/check-ci-support.js --github-output');
		assert.equal(producer.outputs.node, '${{ steps.support.outputs.node }}');
		assert.equal(producer.outputs.peers, '${{ steps.support.outputs.peers }}');
		assert.equal(producer.steps.find(step => step.run === 'node scripts/check-ci-support.js --github-output').id, 'support');
	}
	for (const name of ['verify', 'smoke', 'kit']) runtimeJob(workflow.jobs[name]);
	runtimeJob(workflow.jobs.peers, peersExpression, peerSchedule);
	requiredCommand(workflow.jobs.peers, 'node scripts/run-peer-compat.js --combination "${{ matrix.combination }}" --target "${{ matrix.target }}" --edge "${{ matrix.edge }}"');
	requiredCommand(workflow.jobs.verify, 'npm exec -- svelte-adapter-uws-preflight');
	requiredCommand(workflow.jobs.verify, 'npm run verify:pr');
	requiredCommand(workflow.jobs.verify, 'npm run verify:browser');
	requiredCommand(workflow.jobs.verify, 'npm run test:smooth-stack');
	requiredCommand(workflow.jobs.smoke, 'npm run smoke');
	requiredCommand(workflow.jobs.kit, 'npm run test:kit');
	const { onboarding } = workflow.jobs;
	assert.ok(onboarding && !Object.hasOwn(onboarding, 'if') && !Object.hasOwn(onboarding, 'continue-on-error'), 'Redis tests must run unconditionally');
	// One of the Redis tests builds an application from the fixture.
	requiredCommand(onboarding, 'npm ci --prefix test/fixture');
	const redis = requiredCommand(onboarding, 'npm run test:redis');
	assert.ok(onboarding.services?.redis?.ports?.includes('6379:6379'), 'Redis service must expose port 6379');
	assert.equal(redis.env?.[redisUrlKey], 'redis://127.0.0.1:6379', 'Redis tests must use the onboarding service');
	assert.ok(onboarding.services.postgres && redis.env.POSTGRES_URL, 'Replica tests need PostgreSQL');
	const suites = ['npm run verify:browser', 'npm run test:offline-browser'];
	assert.deepEqual(workflow.jobs.browsers?.strategy?.matrix, { browser: ['firefox', 'webkit'] }, 'Firefox and WebKit must both run');
	browserJob(workflow.jobs.browsers, everyPush, suites, '${{ matrix.browser }}');
	browserJob(workflow.jobs.edge, nightly, suites, 'msedge');
	browserJob(workflow.jobs.safari, everyPush, ['npm run test:safari-smoke']);
	runtimeJob(chaos.jobs['recovery-chaos']);
	requiredCommand(chaos.jobs['recovery-chaos'], 'npm run test:lifecycle');
	requiredCommand(chaos.jobs['recovery-chaos'], 'npm run test:chaos:parallel');
	requiredCommand(chaos.jobs['recovery-chaos'], 'npm exec -- playwright test --config test/chaos/playwright.config.js recovery.spec.js --reporter=line,junit');
	return matrices;
}

if (isScriptEntry(import.meta.url)) {
	const input = readSupport();
	const matrices = validateSupport(input);
	if (process.argv.includes('--github-output')) {
		assert.ok(process.env.GITHUB_OUTPUT, 'GITHUB_OUTPUT is required');
		for (const [name, matrix] of Object.entries(matrices)) appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + JSON.stringify(matrix) + '\n');
	} else console.log('CI support: ' + matrices.node.include.length + ' runtime legs and ' + matrices.peers.include.length + ' peer combinations');
}
