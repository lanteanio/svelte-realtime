import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isScriptEntry } from '../../scripts/script-entry.js';
import { installedBuild, matrixAdapter } from '../../scripts/realtime-siblings.js';
import { entriesFor, matchKnown } from './known-failures.mjs';
import { probeSsrControl, ssrControlExpected } from './ssr-control.mjs';

export function parseViteMajor(version) {
	const match = typeof version === 'string' ? /^(\d+)\./.exec(version.trim()) : null;
	const major = match ? Number(match[1]) : NaN;
	assert.ok(Number.isInteger(major) && major > 0, 'Cannot parse installed Vite version: ' + version);
	return major;
}

export function variantsFor({ kit, vite, viteMajor, platform = process.platform }) {
	if (vite === '5') {
		return [
			{ mode: 'production', args: [] },
			{ mode: 'dev', args: ['--hmr'] }
		];
	}
	return [
		{ mode: 'production', args: [] },
		{ mode: 'dev', args: ['--hmr'] },
		{ mode: 'dev', args: ['--no-devtools'] },
		// Vite 5's dev SSR optimizer only pre-bundles its include list and does not discover late deps.
		...(kit === '2' && viteMajor >= 6 ? [{ mode: 'dev', args: ['--ssr-optimize'] }] : []),
		...(kit === '3' ? ['wrapped', 'none'].flatMap(adapter => [
			{ mode: 'dev', args: ['--hmr', '--adapter', adapter], adapter },
			{ mode: 'production', args: ['--adapter', adapter], adapter }
		]) : []),
		...(kit === '3' && platform === 'win32' ? [
			{ mode: 'production', args: ['--drive-case', 'lower'], driveCase: 'lower' },
			{ mode: 'dev', args: ['--hmr', '--drive-case', 'lower'], driveCase: 'lower' }
		] : [])
	];
}

async function main() {
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));
	const args = process.argv.slice(2);
	const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
	const onlyKit = option('--kit');
	assert.ok(onlyKit === undefined || ['2', '3'].includes(onlyKit), '--kit must be 2 or 3');
	const customFixture = option('--fixture');
	assert.ok(!customFixture || onlyKit, '--fixture requires --kit');
	const reportDir = path.resolve(option('--report-dir', path.join(root, 'test-results')));
	await mkdir(reportDir, { recursive: true });
	const runs = [];
	const commonChecks = [
		'server startup', 'cold WebSocket RPC before any page load', 'browser initial live stores',
		'browser RPC roundtrip', 'server-published live stores', 'HTTP and WebSocket share state',
		'devtools runtime', 'browser has no runtime errors', 'no unsupported HTML hook warning'
	];
	async function installedPackage(fixtureName, packageName) {
		const manifest = path.join(customFixture || path.join(root, 'test', 'fixtures', fixtureName), 'node_modules', packageName, 'package.json');
		return JSON.parse(await readFile(manifest, 'utf8')).version;
	}

	// Kit 2 also runs on Vite 5, which its peer range still admits.
	for (const [kit, vite] of onlyKit ? [[onlyKit, 'locked']] : [['2', 'locked'], ['2', '5'], ['3', 'locked']]) {
		const fixtureName = 'kit' + kit + (vite === '5' ? '-vite5' : '');
		let viteMajor;
		try {
			const build = customFixture ? installedBuild(customFixture) : matrixAdapter(root, path.join(root, 'test', 'fixtures', fixtureName));
			console.log(fixtureName + ': ' + build);
			viteMajor = parseViteMajor(await installedPackage(fixtureName, 'vite'));
		} catch (error) {
			const run = { name: fixtureName, status: 'failed', error: error.stack || String(error) };
			console.error(run.error);
			runs.push(run);
			continue;
		}
		for (const variant of variantsFor({ kit, vite, viteMajor, platform: process.platform })) {
			const name = 'kit' + kit + (vite === '5' ? '-vite5' : '') + '-' + variant.mode + variant.args.join('').replaceAll('--', '-');
			const reportPath = path.join(reportDir, 'kit-compat-' + name + '.json');
			const run = { name, reportPath, status: 'failed' };
			console.log('\nRunning ' + name);
			try {
				if (variant.args.includes('--ssr-optimize')) {
					const viteVersion = await installedPackage(fixtureName, 'vite');
					const control = await probeSsrControl(customFixture ? path.resolve(customFixture) : path.join(root, 'test', 'fixtures', fixtureName));
					run.ssrControl = { vite: viteVersion, statuses: control.statuses };
					if (!control.stable) {
						assert.ok(!ssrControlExpected(viteVersion), 'A plain SvelteKit 2 app did not render under SSR dependency discovery on Vite ' + viteVersion
							+ ', which is expected to render it: ' + control.statuses.join(' '));
						run.status = 'skipped';
						run.reason = 'Vite ' + viteVersion + ' does not render a plain SvelteKit 2 app under SSR dependency discovery';
						console.log('Skipping ' + name + ': ' + run.reason + ' (' + control.statuses.join(' ') + ')');
						runs.push(run);
						continue;
					}
				}
				const adapter = await installedPackage(fixtureName, 'svelte-adapter-uws');
				const known = entriesFor(adapter, name);
				// Require a report produced by this invocation.
				await unlink(reportPath).catch(error => {
					if (error.code !== 'ENOENT') throw error;
				});
				const child = spawn(process.execPath, [
					runner, '--kit', kit, '--vite', vite, '--mode', variant.mode, ...variant.args, '--report', reportPath,
					...(customFixture ? ['--fixture', path.resolve(customFixture)] : []),
					...(known.length ? ['--known-adapter-failures', JSON.stringify(known.map(({ checks, signature, restart }) => ({ checks, signature, restart })))] : [])
				], { cwd: root, env: process.env, stdio: 'inherit', windowsHide: true });
				const [code, signal] = await once(child, 'exit');
				run.exitCode = code;
				run.signal = signal;
				const report = JSON.parse(await readFile(reportPath, 'utf8'));
				run.checks = report.checks;
				if (report.browserBundle) run.browserBundle = report.browserBundle;
				assert.equal(code, 0, name + ' exited unsuccessfully');
				assert.equal(signal, null, name + ' was terminated');
				assert.ok(['passed', 'known-adapter-failure'].includes(report.status), name + ' did not pass');
				assert.equal(report.kit, kit);
				if (vite === '5') assert.match(report.vite, /^5\./, name + ' did not run Vite 5');
				assert.equal(report.mode, variant.mode);
				assert.equal(report.hmr, variant.args.includes('--hmr'));
				assert.equal(report.ssrOptimize, variant.args.includes('--ssr-optimize'));
				assert.equal(report.adapterMode, variant.adapter || 'default');
				assert.equal(report.devtools, !variant.args.includes('--no-devtools'));
				assert.equal(report.driveCase, variant.driveCase || 'as-invoked');
				const expected = variant.mode === 'production' && variant.adapter === 'none' ? []
					: variant.args.includes('--ssr-optimize')
					? ['server startup', 'cold SSR page load before any WebSocket RPC', 'Kit 2 renders stream.load across cold SSR dependency optimization', 'cron publishes from the current module after SSR optimization', 'Vite 6+ optimizes bare svelte-realtime for client and SSR-optimized dependencies from an installed copy']
					: [...commonChecks];
				if (vite === '5' && variant.args.includes('--hmr')) expected.push(
					'existing cron jobs fire after adding a live file',
					'existing cron jobs fire after removing a live file',
					'a generated store refetches after overflow before its first answer',
					'Vite 5 honors the application server alias during dependency resolution',
					'Vite 5 resolves SSR externalization conflict warnings for true, string list, and RegExp',
					'Vite 5 invalidates shared state after resolving a live handler'
				);
				if (kit === '2' && vite !== '5' && !variant.args.includes('--ssr-optimize')) expected.push('live file and the index that passes it on need each other');
				if (variant.mode === 'production') expected.push('production build', 'production browser bundle and offline replay');
				if (variant.driveCase) {
					expected.push('Vite resolves the requested Windows root');
					assert.equal(typeof report.mixedDriveCase, 'boolean');
					run.mixedDriveCase = report.mixedDriveCase;
				}
				if (variant.args.includes('--hmr') && !variant.adapter) expected.push('cron keeps ticking after a hooks-only reload');
				if (kit === '3' && variant.args.includes('--hmr')) expected.push('cron and effects do not double-fire after reloads');
				if (variant.args.includes('--hmr')) expected.push('HMR replaces and removes handlers', 'live stores after HMR', 'one registry reload per live-file save', 'route-only HMR shares HTTP and WebSocket state', 'new live files share HTTP and WebSocket state', 'removed live files unregister without splitting state', 'broken live modules recover without splitting state', 'hooks.ws edits keep live handlers and shared state', 'deleted and recreated hooks.ws restore live handlers and shared state', 'HMR closes sockets with a restart code and no Cloudflare Tunnel warning');
				// The runner records the entry each known failure matched; check it again
				// against this run's own list and the recorded error.
				const knownFor = check => {
					const entry = known[check.known];
					return entry && matchKnown([entry], check.name, check.error) === 0 ? entry : null;
				};
				assert.ok(report.checks.every(check => check.status === 'passed' || (check.status === 'known-adapter-failure' && knownFor(check))),
					name + ' contains a failed check');
				const executed = report.checks.map(check => check.name);
				assert.deepEqual([...executed].sort(), expected.sort(), name + ' did not execute exactly the required checks');
				const hit = report.checks.filter(check => check.status === 'known-adapter-failure');
				run.knownAdapterFailures = hit.map(check => ({ check: check.name, adapter, reason: knownFor(check).reason }));
				run.restarts = report.restarts ?? [];
				// A known failure that did not reproduce is reported so the entry can be
				// narrowed or removed; some reproduce on most runs, not all.
				run.knownFailuresNotReproduced = known.filter(entry => !hit.some(check => knownFor(check) === entry)).map(entry => entry.reason);
				run.status = hit.length ? 'known-adapter-failure' : 'passed';
			} catch (error) {
				run.error = error.stack || String(error);
				console.error(run.error);
			}
			runs.push(run);
		}
	}
	const failed = runs.some(run => run.status === 'failed');
	const withKnown = runs.filter(run => run.status === 'known-adapter-failure');
	const status = failed ? 'failed' : withKnown.length ? 'passed-with-known-adapter-failures' : 'passed';
	const reportPath = path.join(reportDir, 'kit-compat-matrix.json');
	await writeFile(reportPath, JSON.stringify({ status, runs }, null, 2) + '\n');
	const skipped = runs.filter(run => run.status === 'skipped');
	console.log('\nCompatibility matrix: ' + status + ' (' + runs.filter(run => run.status === 'passed').length + '/' + runs.length + ' passed, '
		+ withKnown.length + ' with known adapter failures' + (skipped.length ? ', ' + skipped.length + ' skipped' : '') + ')');
	for (const run of skipped) console.log('  skipped ' + run.name + ': ' + run.reason);
	for (const run of withKnown) {
		for (const entry of run.knownAdapterFailures) {
			console.log('  known adapter failure (svelte-adapter-uws ' + entry.adapter + ') in ' + run.name + ': ' + entry.check + '. ' + entry.reason);
		}
		if (run.restarts?.length) console.log('    server restarted after: ' + run.restarts.join(', '));
	}
	for (const run of runs) {
		if (run.knownFailuresNotReproduced?.length) console.log('  known adapter failure not reproduced in ' + run.name + ': ' + run.knownFailuresNotReproduced.join('; '));
	}
	console.log('Report: ' + reportPath);
	if (failed) process.exitCode = 1;
}

if (isScriptEntry(import.meta.url)) await main();
