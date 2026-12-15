#!/usr/bin/env node
// The shared tool packs the sibling heads once. Reuse those exact archives in
// the applications run by the Kit matrix, legacy Svelte and scaffold checks.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNpmCli } from './npm-cli.js';
import { isScriptEntry } from './script-entry.js';

const adapter = 'svelte-adapter-uws';
const extensions = 'svelte-adapter-uws-extensions';
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const record = directory => join(directory, 'node_modules', '.siblings.json');
const cutsAt = directory => existsSync(record(directory)) ? read(record(directory)) : {};

// npm can rewrite its hidden lock without replacing files, or reinstall a
// different build at the same version. Compare the installed package with
// the cut in archive order. Nested dependencies can be hoisted by npm.
function matchesCut(directory, name, cut) {
	const installed = join(directory, 'node_modules', name);
	if (!cut.tarball || !existsSync(cut.tarball) || !existsSync(join(installed, 'package.json'))) return false;
	try {
		const tar = flags => execFileSync('tar', [flags, basename(cut.tarball), '--exclude=package/node_modules'], {
			cwd: dirname(cut.tarball), windowsHide: true, maxBuffer: 256 * 1024 * 1024
		});
		const files = tar('-tzf').toString().trim().split(/\r?\n/);
		const bytes = tar('-xOzf');
		let offset = 0;
		for (const file of files) {
			if (file.endsWith('/')) continue;
			if (!file.startsWith('package/') || file.split('/').includes('..')) return false;
			const content = readFileSync(join(installed, file.slice('package/'.length)));
			if (!content.equals(bytes.subarray(offset, offset + content.length))) return false;
			offset += content.length;
		}
		return offset === bytes.length;
	} catch {
		// A cut can be pruned after the install. Never claim an unverified build.
		return false;
	}
}

export function installedCut(directory, name = adapter) {
	const cut = cutsAt(directory)[name];
	return cut && matchesCut(directory, name, cut) ? cut : null;
}

// An archive can be pruned while the root installation remains in use.
// Compare both trees, including extra files that could affect resolution.
// Installed dependencies may be hoisted differently in each app.
function samePackage(left, right, packageRoot = true) {
	if (packageRoot) {
		const pkg = read(join(left, 'package.json'));
		for (const name of pkg.bundleDependencies ?? pkg.bundledDependencies ?? []) {
			const a = join(left, 'node_modules', name);
			const b = join(right, 'node_modules', name);
			if (!existsSync(a) || !existsSync(b) || !samePackage(a, b, false)) return false;
		}
	}
	const entries = dir => readdirSync(dir).filter(name => !packageRoot || name !== 'node_modules');
	const files = entries(left);
	const other = new Set(entries(right));
	return files.length === other.size && files.every(name => {
		if (!other.has(name)) return false;
		const a = join(left, name);
		const b = join(right, name);
		return statSync(a).isDirectory()
			? statSync(b).isDirectory() && samePackage(a, b, false)
			: statSync(b).isFile() && readFileSync(a).equals(readFileSync(b));
	});
}

function matchesRoot(root, fixture, name) {
	const installed = dir => join(dir, 'node_modules', name);
	return existsSync(join(installed(root), 'package.json')) && existsSync(join(installed(fixture), 'package.json')) &&
		samePackage(installed(root), installed(fixture));
}

// A peer-boundary run supplies its own fixture. The default matrix must
// actually exercise the adapter selected by the local sibling install.
export function matrixAdapter(root, fixture, name = adapter) {
	const selected = cutsAt(root)[name];
	if (!selected) return installedBuild(fixture, name);
	const label = name === adapter ? 'adapter' : name;
	const hasArchive = Boolean(selected.tarball && existsSync(selected.tarball));
	if (hasArchive && !matchesCut(root, name, selected)) {
		throw new Error(root + ' resolves ' + installedBuild(root, name) +
			' instead of the root ' + label + ' cut ' + selected.commit.slice(0, 12) +
			'. Run npm run siblings to reinstall the fixtures.');
	}
	if ((hasArchive && !matchesCut(fixture, name, selected)) || !matchesRoot(root, fixture, name)) {
		throw new Error(fixture + ' resolves ' + installedBuild(fixture, name) +
			' instead of the root ' + label + ' cut ' + selected.commit.slice(0, 12) +
			'. Run npm run siblings to reinstall the fixtures.');
	}
	return installedBuild(root, name);
}

const siblingsOf = directory => {
	const pkg = read(join(directory, 'package.json'));
	return [adapter, extensions].filter(name => pkg.dependencies?.[name] || pkg.devDependencies?.[name]);
};

/** Name every sibling build in a fixture, or refuse one that differs from the root cuts. */
export function fixtureBuilds(root, fixture) {
	return siblingsOf(fixture).map(name => matrixAdapter(root, fixture, name));
}

/** The sibling cuts the root installation selected that this app depends on. */
export function selectedCuts(root, fixture) {
	const cuts = cutsAt(root);
	return siblingsOf(fixture).flatMap(name => cuts[name] ? [{ name, ...cuts[name] }] : []);
}

/**
 * Keep the local sibling cuts in a fixture, reinstalling them when npm ci put
 * the registry packages back. Returns false when the root has none selected.
 */
export function keepSiblingCuts(root, relative, flags) {
	const fixture = resolve(root, relative);
	const selected = selectedCuts(root, fixture);
	if (!selected.length) return false;
	const cuts = cutsAt(root);
	for (const { name, commit, tarball } of selected) {
		if (tarball && existsSync(tarball) && !matchesCut(root, name, cuts[name])) {
			const label = name === adapter ? 'adapter' : name;
			throw new Error(root + ' resolves ' + installedBuild(root, name) +
				' instead of the root ' + label + ' cut ' + commit.slice(0, 12) +
				'. Run npm run siblings to reinstall the fixtures.');
		}
	}
	const mismatched = selected.filter(({ name, tarball }) => {
		const hasArchive = Boolean(tarball && existsSync(tarball));
		return (hasArchive && !matchesCut(fixture, name, cuts[name])) || !matchesRoot(root, fixture, name);
	});
	if (mismatched.length) {
		for (const { name, tarball } of selected) {
			if (!tarball || !existsSync(tarball)) {
				throw new Error('Sibling cut archive for ' + name + ' is missing (' + (tarball || 'none') + '). Run npm run siblings to rebuild it.');
			}
		}
		installFixtures(root, { [relative]: flags }, cuts);
	} else {
		const existing = cutsAt(fixture);
		const missingOrStale = selected.some(({ name }) => JSON.stringify(existing[name]) !== JSON.stringify(cuts[name]));
		if (missingOrStale) {
			const updated = { ...existing };
			for (const { name } of selected) updated[name] = cuts[name];
			writeFileSync(record(fixture), JSON.stringify(updated, null, '\t') + '\n');
		}
	}
	return true;
}

export function installedBuild(directory, name = adapter) {
	const manifest = join(directory, 'node_modules', name, 'package.json');
	if (!existsSync(manifest)) return name + ' not installed';
	const cut = installedCut(directory, name);
	const requested = read(join(directory, 'package.json')).dependencies?.[name];
	const source = cut ? 'local cut ' + cut.commit.slice(0, 12)
		: cutsAt(directory)[name] ? 'no verified cut'
		: requested?.startsWith('file:') ? basename(requested.slice(5)) : 'registry';
	return name + ' ' + read(manifest).version + ' (' + source + ')';
}

function installFixture(directory, flags, cuts, realtimePack) {
	const files = ['package.json', 'package-lock.json'].map(name => join(directory, name));
	const original = files.map(file => readFileSync(file));
	try {
		execFileSync(process.execPath, [
			resolveNpmCli(), 'install', ...flags, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund',
			...Object.values(cuts).map(cut => cut.tarball), ...(realtimePack ? [realtimePack] : [])
		], { cwd: directory, stdio: 'inherit', windowsHide: true });
	} finally {
		files.forEach((file, i) => {
			if (!existsSync(file) || !readFileSync(file).equals(original[i])) writeFileSync(file, original[i]);
		});
	}
	for (const [name, cut] of Object.entries(cuts)) {
		const installed = read(join(directory, 'node_modules', name, 'package.json'));
		if (installed.version !== cut.version) throw new Error(directory + ' did not install ' + cut.tarball);
	}
	writeFileSync(record(directory), JSON.stringify({ ...cutsAt(directory), ...cuts }, null, '\t') + '\n');
}

// A file: directory does not refresh an existing packed copy at the same
// version. Give npm a fresh archive of the checkout for --install-links apps.
function packRealtime(root, destination) {
	const [packed] = JSON.parse(execFileSync(process.execPath, [
		resolveNpmCli(), 'pack', '--ignore-scripts', '--json', '--pack-destination', destination
	], { cwd: root, encoding: 'utf8', windowsHide: true }));
	return join(destination, packed.filename);
}

export function installFixtures(root, installModes, cuts = cutsAt(root)) {
	let scratch, archive;
	try {
		for (const [relative, flags] of Object.entries(installModes)) {
			if (relative === '.') continue;
			const directory = resolve(root, relative);
			const names = siblingsOf(directory);
			if (cuts) {
				const selected = Object.fromEntries(names.filter(name => cuts[name]).map(name => [name, cuts[name]]));
				if (!Object.keys(selected).length) continue;
				const packed = flags.includes('--install-links');
				if (packed && !archive) {
					scratch = mkdtempSync(join(tmpdir(), 'realtime-fixture-'));
					archive = packRealtime(root, scratch);
				}
				installFixture(directory, flags, selected, packed ? archive : undefined);
			}
			console.log(relative + ': ' + names.map(name => installedBuild(directory, name)).join(', '));
			if (cuts) console.log('Restore registry packages with npm ci ' + [...flags, '--prefix', relative].join(' '));
		}
	} finally {
		if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
	}
}

async function main(args) {
	const tool = fileURLToPath(new URL('./siblings.js', import.meta.url));
	const root = args.includes('--for') ? resolve(args[args.lastIndexOf('--for') + 1] ?? '.') : process.cwd();
	const status = args.includes('--status');
	const only = args.includes('--only') ? args[args.lastIndexOf('--only') + 1]?.split(',').filter(Boolean) : null;
	const previous = only ? cutsAt(root) : {};
	const output = execFileSync(process.execPath, [tool, ...args], {
		stdio: status ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8', windowsHide: true
	});
	if (read(join(root, 'package.json')).name !== 'svelte-realtime' || args.includes('--cut-only') || (!status && only?.length === 0)) {
		if (status) process.stdout.write(output);
		return;
	}
	const selected = cutsAt(root);
	if (status) {
		// Preserve the shared tool's checkout-drift hints for matching cuts.
		for (const line of output.trimEnd().split(/\r?\n/)) {
			const name = line.split(' ')[0];
			console.log(selected[name] && !installedCut(root, name) ? installedBuild(root, name) : line);
		}
	} else if (Object.keys(previous).length) {
		// The shared installer records just the --only selection.
		writeFileSync(record(root), JSON.stringify({ ...previous, ...selected }, null, '\t') + '\n');
	}
	const { installModes } = await import('./check-lockfiles.js');
	installFixtures(root, installModes, status ? null : selected);
}

if (isScriptEntry(import.meta.url)) {
	try { await main(process.argv.slice(2)); }
	catch (error) {
		console.error('siblings: ' + error.message);
		process.exitCode = 1;
	}
}
