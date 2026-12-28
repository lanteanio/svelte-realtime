#!/usr/bin/env node
// Install the sibling packages' local heads into a repository, as packed tarballs.
//
//   node siblings.mjs [--for <repo>] [--ref <ref>] [--only <name,name>] [--cut-only]
//   node siblings.mjs --status [--for <repo>]
//   --root <dir> (or SIBLINGS_ROOT) names the directory that holds the sibling checkouts,
//   for a worktree that does not sit beside them.
//
// Run it from a repository of the family (or name one with --for). Every family
// package that repository depends on is packed from its sibling checkout's
// committed head and installed over the registry version. package.json and the
// lockfile of the repository are left byte-identical. `npm ci` goes back to the
// registry versions.
//
// A cut is the `npm pack` of one commit, packed from a clean export of that commit
// (never from the working tree), kept in <parent>/__cuts/<name>-<version>-<commit12>.tgz.
// It is the same file `npm publish` would upload from a clean checkout of that commit.

import { spawnSync } from 'node:child_process';
import {
	cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
	rmSync, statSync, statfsSync, writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const FAMILY = [
	'svelte-adapter-uws',
	'svelte-adapter-ws',
	'svelte-adapter-bunserve',
	'svelte-adapter-uws-extensions',
	'svelte-realtime'
];
// Cuts kept per package; older ones are removed after a new one is packed.
const KEEP = 3;
// A cut needs a scratch export and a tarball; refuse to start below this.
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;
const WINDOWS = process.platform === 'win32';

// Two levels above this file: the directory that holds the checkouts when the
// file sits in <root>/<repository>/scripts.
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

class Refusal extends Error {}

/**
 * Where the sibling checkouts are: beside the target, or (for a worktree that
 * lives elsewhere) the directory this tool is kept under.
 * @param {string} target @param {string[]} names
 */
function familyRoot(target, names, named = null) {
	for (const root of named ? [named] : [dirname(target), TOOL_ROOT]) {
		if (names.every((name) => existsSync(join(root, name, '.git')))) return root;
	}
	throw new Refusal('no checkouts of ' + names.join(', ') + ' under ' + (named || dirname(target) + ' or ' + TOOL_ROOT) + '; name their directory with --root');
}

/** @param {string[]} argv */
function parseArguments(argv) {
	const options = { target: process.cwd(), root: process.env.SIBLINGS_ROOT || null, ref: 'HEAD', only: null, status: false, cutOnly: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => {
			const next = argv[++i];
			if (next === undefined || next.startsWith('--')) throw new Refusal(arg + ' needs a value');
			return next;
		};
		if (arg === '--for') options.target = value();
		else if (arg === '--ref') options.ref = value();
		else if (arg === '--root') options.root = value();
		else if (arg === '--only') options.only = value().split(',').filter(Boolean);
		else if (arg === '--status') options.status = true;
		else if (arg === '--cut-only') options.cutOnly = true;
		else throw new Refusal('unknown argument: ' + arg);
	}
	options.target = resolve(options.target);
	if (options.root) options.root = resolve(options.root);
	return options;
}

/**
 * Run a program without a shell and return its stdout, or throw with its output.
 * @param {string} program @param {string[]} args @param {{ cwd?: string, windowsVerbatimArguments?: boolean }} [options]
 */
function run(program, args, options = {}) {
	const result = spawnSync(program, args, {
		cwd: options.cwd,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		windowsHide: true,
		...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
	});
	if (result.error) throw new Refusal(program + ' could not start: ' + result.error.message);
	if (result.status !== 0) {
		throw new Refusal(program + ' ' + args.slice(0, 3).join(' ') + ' failed:\n' +
			(result.stderr || result.stdout || 'exit ' + result.status).trim());
	}
	return result.stdout;
}

/** Quote one argument for Windows cmd.exe /d /s /c. @param {string} text */
export function quoteCmdArg(text) {
	const value = String(text);
	if (/[\r\n]/.test(value)) throw new Refusal('Windows command argument cannot contain a line break');
	if (value !== '' && !/[\s"^&|<>()%]/.test(value)) return value;
	const escaped = value
		.replace(/(\\*)"/g, '$1$1""')
		.replace(/(\\*)(?=%|$)/g, '$1$1')
		.replace(/%/g, '"^%"');
	return '"' + escaped + '"';
}

/** Build the outer-quoted /c command line for running npm.cmd on Windows. @param {string[]} args */
export function windowsNpmCommand(args) {
	return '"' + ['npm.cmd', ...args].map(quoteCmdArg).join(' ') + '"';
}

/** npm is a .cmd on Windows and needs the command interpreter there. */
function npm(args, cwd) {
	if (!WINDOWS) return run('npm', args, { cwd });
	return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', windowsNpmCommand(args)], {
		cwd,
		windowsVerbatimArguments: true
	});
}

/** @param {string} repo @param {string[]} args */
const git = (repo, args) => run('git', ['--no-optional-locks', '-C', repo, ...args]).trim();

/** @param {string} file */
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/**
 * The family packages a repository depends on, in dependency order.
 * @param {string} target
 */
export function siblingsOf(target) {
	const manifestPath = join(target, 'package.json');
	if (!existsSync(manifestPath)) throw new Refusal(target + ' has no package.json');
	const manifest = readJson(manifestPath);
	// A stray package.json without a name is somebody's scratch install, not a package.
	if (typeof manifest.name !== 'string' || !manifest.name) throw new Refusal(manifestPath + ' names no package');
	const named = { ...manifest.peerDependencies, ...manifest.devDependencies, ...manifest.dependencies };
	return { manifest, names: FAMILY.filter((name) => name !== manifest.name && name in named) };
}

/**
 * Pack one commit of a sibling into the cut store, or reuse the cut that exists.
 * @param {string} name @param {string} checkout @param {string} ref @param {string} store
 */
function cut(name, checkout, ref, store) {
	if (!existsSync(join(checkout, '.git'))) throw new Refusal('no checkout of ' + name + ' at ' + checkout);
	const commit = git(checkout, ['rev-parse', '--verify', ref + '^{commit}']);
	const version = JSON.parse(git(checkout, ['show', commit + ':package.json'])).version;
	const file = join(store, `${name}-${version}-${commit.slice(0, 12)}.tgz`);
	if (existsSync(file)) return { name, version, commit, file, packed: false };

	if (statfsSync(store).bavail * statfsSync(store).bsize < MIN_FREE_BYTES) {
		throw new Refusal('less than 5 GB free on the drive of ' + store + '; not packing ' + name);
	}
	const scratch = mkdtempSync(join(tmpdir(), 'sibling-cut-'));
	try {
		const exported = join(scratch, 'export');
		const archive = join(scratch, 'export.tar');
		mkdirSync(exported);
		// An export applies the repository's line-ending rules; a working tree on
		// Windows may not have them.
		git(checkout, ['archive', '--format=tar', '-o', archive, commit]);
		run('tar', ['-xf', 'export.tar', '-C', 'export'], { cwd: scratch });
		const manifest = readJson(join(exported, 'package.json'));
		// Bundled dependencies are packed out of node_modules, which no commit holds.
		for (const bundled of manifest.bundleDependencies || manifest.bundledDependencies || []) {
			const installed = join(checkout, 'node_modules', bundled);
			if (!existsSync(installed)) {
				throw new Refusal(name + ' bundles ' + bundled + ', which is not installed in ' + checkout + ' (run npm ci there)');
			}
			cpSync(installed, join(exported, 'node_modules', bundled), { recursive: true, dereference: true });
		}
		const out = join(scratch, 'out');
		mkdirSync(out);
		npm(['pack', '--pack-destination', out, '--loglevel=error'], exported);
		const packed = readdirSync(out).filter((entry) => entry.endsWith('.tgz'));
		if (packed.length !== 1) throw new Refusal('npm pack of ' + name + ' produced ' + packed.length + ' tarballs');
		try { renameSync(join(out, packed[0]), file); }
		catch { cpSync(join(out, packed[0]), file); }
	} finally {
		rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
	prune(name, store, file);
	return { name, version, commit, file, packed: true };
}

/** Keep the newest cuts of a package. @param {string} name @param {string} store @param {string} keep */
function prune(name, store, keep) {
	const pattern = new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-\\d[^/]*-[0-9a-f]{12}\\.tgz$');
	const cuts = readdirSync(store)
		.filter((entry) => pattern.test(entry))
		.map((entry) => ({ path: join(store, entry), time: statSync(join(store, entry)).mtimeMs }))
		.sort((a, b) => b.time - a.time);
	for (const old of cuts.slice(KEEP)) if (old.path !== keep) rmSync(old.path, { force: true });
}

// The files of an npm archive by path. Read in memory, because unpacking
// hundreds of files for every app takes seconds on Windows.
function archivedFiles(tarball) {
	const tar = gunzipSync(readFileSync(tarball));
	const files = new Map();
	let longPath;
	for (let at = 0; tar[at];) {
		const field = (from, length) => tar.toString('utf8', at + from, at + from + length).split('\0', 1)[0];
		const size = parseInt(field(124, 12), 8);
		if (!(size >= 0)) throw new Error('Damaged archive');
		const type = field(156, 1);
		const body = tar.subarray(at + 512, at + 512 + size);
		if (type === 'x') longPath = /(?:^|\n)\d+ path=(.*)\n/.exec(body.toString())?.[1];
		else {
			const prefix = field(345, 155);
			const path = longPath ?? (prefix ? prefix + '/' : '') + field(0, 100);
			longPath = undefined;
			if (type === '0') files.set(path, body);
			else if (type !== '5') throw new Error('Unexpected entry ' + path);
		}
		at += 512 + Math.ceil(size / 512) * 512;
	}
	return files;
}

// npm can rewrite its hidden lock without replacing files, or reinstall a
// different build at the same version. Compare every installed file with the
// cut. Nested dependencies can be hoisted by npm.
export function matchesCut(directory, name, cut) {
	const installed = join(directory, 'node_modules', name);
	if (!cut?.tarball || !existsSync(cut.tarball) || !existsSync(join(installed, 'package.json'))) return false;
	try {
		const manifest = readJson(join(installed, 'package.json'));
		if (manifest.name !== name || manifest.version !== cut.version) return false;
		const archived = archivedFiles(cut.tarball);
		for (const path of archived.keys()) if (path.startsWith('package/node_modules/')) archived.delete(path);
		const matches = (dir, prefix) => readdirSync(dir, { withFileTypes: true }).every(entry => {
			const path = prefix + entry.name;
			if (path === 'package/node_modules') return true;
			if (entry.isDirectory()) return matches(join(dir, entry.name), path + '/');
			const content = archived.get(path);
			archived.delete(path);
			return content !== undefined && readFileSync(join(dir, entry.name)).equals(content);
		});
		return matches(installed, 'package/') && archived.size === 0;
	} catch {
		// A cut can be pruned after the install. Never claim an unverified build.
		return false;
	}
}

/**
 * Merge newly installed cuts over still-matching entries from node_modules/.siblings.json.
 * @param {string} target
 * @param {{ name: string, version: string, commit: string, file: string }[]} cuts
 */
export function mergeSiblingsRecord(target, cuts) {
	const recordPath = join(target, 'node_modules', '.siblings.json');
	/** @type {Record<string, { version: string, commit: string, tarball: string }>} */
	const record = Object.create(null);
	if (existsSync(recordPath)) {
		try {
			const previous = readJson(recordPath);
			if (previous && typeof previous === 'object' && !Array.isArray(previous)) {
				for (const [name, entry] of Object.entries(previous)) {
					if (!FAMILY.includes(name)) continue;
					if (!entry || typeof entry !== 'object' || typeof entry.version !== 'string' || typeof entry.commit !== 'string' || typeof entry.tarball !== 'string') continue;
					const installedPath = join(target, 'node_modules', name, 'package.json');
					if (!existsSync(installedPath)) continue;
					try {
						if (readJson(installedPath).version === entry.version) record[name] = entry;
					} catch {
						// Drop entries whose installed manifest cannot be read.
					}
				}
			}
		} catch {
			// Ignore a malformed record and rebuild from the current cuts.
		}
	}
	for (const entry of cuts) {
		record[entry.name] = {
			version: entry.version,
			commit: entry.commit,
			tarball: entry.file
		};
	}
	return record;
}

// Creating the marker or a top-level test cache after npm finishes makes
// node_modules newer than .package-lock.json. npm then discards the resolved
// tarball URLs. Reserve the entries before npm records the installed tree.
export function prepareSiblingsRecord(directory) {
	const modules = join(directory, 'node_modules');
	if (existsSync(join(directory, 'vitest.config.js'))) {
		for (const name of ['.vite-temp', '.vite', '.vitest-cache']) mkdirSync(join(modules, name), { recursive: true });
	}
	const file = join(modules, '.siblings.json');
	if (!existsSync(file)) {
		mkdirSync(modules, { recursive: true });
		writeFileSync(file, '{}\n');
	}
	return file;
}

// npm can silently remove a working optional native package when the URL
// becomes unreachable. Ask for the same tarball explicitly in that case so
// npm fails before changing the install. Respect an app's own native version.
export function retainedNative(directory, cuts) {
	const adapter = 'svelte-adapter-uws';
	const addon = 'uWebSockets.js';
	if (!cuts[adapter] || process.env.npm_config_omit?.split(/\s+/).includes('optional') ||
		process.env.npm_config_optional === 'false' || !existsSync(join(directory, 'node_modules', addon, 'package.json'))) return [];
	const app = readJson(join(directory, 'package.json'));
	if (app.dependencies?.[addon] || app.devDependencies?.[addon] || app.optionalDependencies?.[addon] ||
		!matchesCut(directory, adapter, cuts[adapter])) return [];
	const source = readJson(join(directory, 'node_modules', adapter, 'package.json')).optionalDependencies?.[addon];
	return /^(https?|file):/.test(source) ? [source] : [];
}

/**
 * Install cuts into a repository without changing its package.json or lockfile.
 * @param {string} target @param {{ name: string, version: string, commit: string, file: string }[]} cuts
 * @param {string[]} names
 */
function install(target, cuts, names) {
	if (!existsSync(join(target, 'node_modules'))) {
		throw new Refusal(target + ' has no node_modules; run npm ci there first');
	}
	// npm reconciles packages omitted from this install against the lock. A
	// same-version release can have different files and native dependencies.
	const record = mergeSiblingsRecord(target, cuts);
	for (const [name, entry] of Object.entries(record)) {
		if (!names.includes(name)) delete record[name];
		else if (!cuts.some(cut => cut.name === name) && !matchesCut(target, name, entry)) {
			throw new Refusal('Cannot verify the previous cut of ' + name + '. Include it in --only to rebuild it.');
		}
	}
	const recordPath = prepareSiblingsRecord(target);
	const guarded = ['package.json', 'package-lock.json']
		.map((entry) => join(target, entry))
		.filter((path) => existsSync(path))
		.map((path) => ({ path, bytes: readFileSync(path) }));
	try {
		// npm 11 can omit an explicit tarball when it is only an optional peer.
		// Treat local cuts as development installs without saving the change.
		npm(['install', '--save-dev', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error',
			...Object.values(record).map((entry) => entry.tarball), ...retainedNative(target, record)], target);
	} finally {
		for (const { path, bytes } of guarded) {
			if (existsSync(path) && readFileSync(path).equals(bytes)) continue;
			writeFileSync(path, bytes);
			console.log('restored ' + basename(path) + ' (npm had rewritten it)');
		}
	}
	for (const [name, entry] of Object.entries(record)) {
		if (!matchesCut(target, name, entry)) throw new Refusal(name + ' does not match ' + entry.tarball);
	}
	writeFileSync(recordPath, JSON.stringify(record, null, '\t') + '\n');
}

/** What is installed, and whether the sibling checkouts have moved since. @param {string} target */
function status(target, root) {
	const { names } = siblingsOf(target);
	const recordPath = join(target, 'node_modules', '.siblings.json');
	const record = existsSync(recordPath) ? readJson(recordPath) : {};
	for (const name of names) {
		const installedPath = join(target, 'node_modules', name, 'package.json');
		const installed = existsSync(installedPath) ? readJson(installedPath).version : 'not installed';
		const cutOf = record[name];
		let head = '';
		try { head = git(join(familyRoot(target, [name], root), name), ['rev-parse', 'HEAD']); } catch { /* no checkout to compare with */ }
		if (cutOf && cutOf.version === installed && matchesCut(target, name, cutOf)) {
			const stale = head && head !== cutOf.commit ? ', its checkout is now at ' + head.slice(0, 8) : '';
			console.log(`${name} ${installed} (local cut ${cutOf.commit.slice(0, 8)}${stale})`);
		} else {
			console.log(`${name} ${installed} (${cutOf ? 'no verified cut' : 'registry'})`);
		}
	}
	if (names.length === 0) console.log(basename(target) + ' depends on no family package');
}

function main() {
	const options = parseArguments(process.argv.slice(2));
	if (options.status) return status(options.target, options.root);

	const { manifest, names } = siblingsOf(options.target);
	const wanted = options.only ? names.filter((name) => options.only.includes(name)) : names;
	if (options.only) {
		const unknown = options.only.filter((name) => !names.includes(name));
		if (unknown.length) throw new Refusal(manifest.name + ' does not depend on ' + unknown.join(', '));
	}
	if (wanted.length === 0) {
		console.log(manifest.name + ' depends on no family package; nothing to do');
		return;
	}
	const parent = familyRoot(options.target, wanted, options.root);
	const store = join(parent, '__cuts');
	mkdirSync(store, { recursive: true });

	const cuts = wanted.map((name) => cut(name, join(parent, name), options.ref, store));
	if (!options.cutOnly) install(options.target, cuts, names);
	for (const entry of cuts) {
		console.log(`${entry.name} ${entry.version} (local cut ${entry.commit.slice(0, 8)}${entry.packed ? ', packed now' : ''})` +
			(options.cutOnly ? ' ' + entry.file : ''));
	}
	if (!options.cutOnly) console.log('installed into ' + options.target + '; npm ci goes back to the registry versions');
}

function isMain() {
	if (typeof import.meta.main === 'boolean') return import.meta.main;
	const arg = process.argv[1];
	if (!arg) return false;
	let entry;
	try { entry = realpathSync.native(createRequire(import.meta.url).resolve(resolve(arg))); } catch { return false; }
	const file = realpathSync.native(new URL(import.meta.url));
	return WINDOWS ? entry.toLowerCase() === file.toLowerCase() : entry === file;
}

if (isMain()) {
	try {
		main();
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		console.error('siblings: ' + error.message);
		process.exitCode = 1;
	}
}
