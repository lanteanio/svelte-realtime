#!/usr/bin/env node
// Install the fixture and exercise two real clients in dev and production.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installModes } from './check-lockfiles.js';
import { fixtureBuilds, keepSiblingCuts } from './realtime-siblings.js';
import { isScriptEntry } from './script-entry.js';

export function prepareSmokeFixture(root, fixture, run, modes = installModes) {
	const fixtureDir = resolve(root, fixture);
	const flags = modes[fixture] ?? [];
	if (!existsSync(resolve(fixtureDir, 'node_modules')) || !keepSiblingCuts(root, fixture, flags)) {
		run(['ci', ...flags, '--prefix', fixture]);
		keepSiblingCuts(root, fixture, flags);
	}
	return fixtureBuilds(root, fixtureDir);
}

if (isScriptEntry(import.meta.url)) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const npm = process.env.npm_execpath;
	if (!npm) throw new Error('Run this checkpoint with npm run smoke.');
	function run(args) {
		const result = spawnSync(process.execPath, [npm, ...args], { cwd: root, stdio: 'inherit', env: process.env });
		if (result.error) throw result.error;
		if (result.status !== 0) process.exit(result.status || 1);
	}
	console.log(`smoke: Node ${process.version}, ${process.platform}/${process.arch}`);
	run(['--version']);
	const fixture = 'test/fixture';
	for (const build of prepareSmokeFixture(root, fixture, run)) console.log('smoke: ' + build);
	for (const name of ['svelte-realtime', '@sveltejs/kit', 'svelte']) {
		const file = name === 'svelte-realtime' ? 'package.json' : `test/fixture/node_modules/${name}/package.json`;
		console.log(`smoke: ${name}@${JSON.parse(readFileSync(resolve(root, file), 'utf8')).version}`);
	}
	run(['exec', '--', 'playwright', 'install', 'chromium']);
	run(['exec', '--', 'playwright', 'test', '--config', 'test/e2e/smoke.config.js']);
	console.log('smoke: two independent browser clients exchanged live data in dev and built production');
}
