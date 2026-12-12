#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import semver from 'semver';
import { isScriptEntry } from './script-entry.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = 'test/fixtures/svelte4';
const exact = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const commands = [
	'npm ci --install-links',
	'npm exec -- svelte-adapter-uws-preflight',
	'npm exec -- playwright install --with-deps chromium',
	'npm run build', 'npm run check', 'npm run stores', 'npm run smoke'
];

export function readProfile(directory = root) {
	const json = (path) => JSON.parse(readFileSync(resolve(directory, path), 'utf8'));
	return {
		pkg: json(fixturePath + '/package.json'),
		lock: json(fixturePath + '/package-lock.json'),
		owner: json('package.json')
	};
}

export function validateProfile({ pkg, lock, owner }) {
	const scripts = {
		check: 'svelte-kit sync && svelte-check --tsconfig ./jsconfig.json',
		build: 'svelte-kit sync && vite build', stores: 'node stores.mjs', smoke: 'node smoke.mjs'
	};
	for (const [name, command] of Object.entries(scripts)) {
		assert.equal(pkg.scripts[name], command, 'Fixture must run its ' + name + ' check');
	}
	assert.ok(semver.intersects(pkg.engines.node, owner.engines.node), 'Fixture and package Node engines must overlap');
	assert.equal(pkg.dependencies['svelte-realtime'], 'file:../../..', 'Fixture must test the current checkout');
	for (const section of ['dependencies', 'devDependencies']) {
		assert.deepEqual(lock.packages[''][section], pkg[section], 'Fixture manifest/lock drift in ' + section);
		for (const [name, version] of Object.entries(pkg[section])) {
			if (name === 'svelte-realtime') continue;
			assert.match(version, exact, name + ' must be an exact version');
			assert.equal(lock.packages['node_modules/' + name]?.version, version, name + ' lock version drift');
		}
	}
	assert.match(pkg.dependencies.svelte, /^4\./, 'Fixture must remain on Svelte 4');
	const packed = lock.packages['node_modules/svelte-realtime'];
	assert.ok(packed && !packed.link, 'Install with --install-links to test a packed checkout');
	assert.equal(packed.resolved, 'file:../../..', 'Packed fixture must resolve this checkout rather than a registry artifact');
	assert.equal(packed.version, owner.version, 'Packed checkout version drift: run npm install --package-lock-only --install-links --ignore-scripts in ' + fixturePath);
	for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'peerDependenciesMeta', 'engines', 'bin']) {
		const expected = owner[field] ?? {};
		const actual = packed[field] ?? {};
		assert.deepEqual(actual, field === 'bin' ? Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, value.replace(/^\.\//, '')])) : expected, 'Packed checkout metadata drift: ' + field);
	}
}

export function validateWorkflow(workflow) {
	const job = workflow.jobs?.svelte4;
	assert.equal(job?.defaults?.run?.['working-directory'], fixturePath, 'Svelte 4 CI must run inside its fixture');
	assert.ok(!Object.hasOwn(job, 'if') && !Object.hasOwn(job, 'continue-on-error'), 'Svelte 4 CI must run and fail on errors');
	const runs = job.steps.filter(step => step.run && !Object.hasOwn(step, 'if') && !Object.hasOwn(step, 'continue-on-error'));
	let index = 0;
	for (const step of runs) {
		if (step.run === commands[index]) index++;
	}
	assert.equal(index, commands.length, 'Missing or out-of-order Svelte 4 CI command: ' + commands[index]);
}

export function trackedArtifacts(directory = root) {
	return execFileSync('git', ['ls-files', '-z'], { cwd: directory, encoding: 'utf8', windowsHide: true })
		.split('\0').filter((path) => /(?:^|\/)(?:build|\.svelte-kit|node_modules)\//.test(path) || /^test\/.*\/src\/live\/\$types\.d\.ts$/.test(path));
}

export function checkSupport(directory = root) {
	const profile = readProfile(directory);
	validateProfile(profile);
	validateWorkflow(parse(readFileSync(resolve(directory, '.github/workflows/verify.yml'), 'utf8')));
	assert.deepEqual(trackedArtifacts(directory), [], 'Generated build/dependency artifacts must not be tracked');
}

if (isScriptEntry(import.meta.url)) {
	try { checkSupport(); console.log('Svelte 4 fixture lock, CI and artifact checks passed'); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}
