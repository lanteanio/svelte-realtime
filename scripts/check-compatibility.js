// Check what npm installs and what the CLI and the guides ask a consumer to install.
// npm run siblings can put newer packages in node_modules without changing the lock.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import * as cli from '../src/cli-utils.js';
import { isScriptEntry } from './script-entry.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const ADAPTER = 'svelte-adapter-uws';
const EXTENSIONS = 'svelte-adapter-uws-extensions';
const NATIVE = 'uWebSockets.js';
const KIT = '@sveltejs/kit';
const ARCHIVE = /uWebSockets\.js(?:\/archive\/refs\/tags\/|#)v(\d+\.\d+\.\d+)/g;

export function readCompatibility(directory = root) {
	const read = (file) => JSON.parse(readFileSync(resolve(directory, file), 'utf8'));
	const installed = (name) => read('node_modules/' + name + '/package.json');
	const native = [ADAPTER + '/node_modules/' + NATIVE, NATIVE]
		.find((name) => existsSync(resolve(directory, 'node_modules', name, 'package.json')));
	const { packages } = read('package-lock.json');
	// The fixture apps install the adapter from their own lockfiles, with the same
	// archive. A test that is running keeps its peer-compat- folders beside them.
	const pinning = ['README.md', 'MIGRATION.md', ...readdirSync(resolve(directory, 'docs')).filter((file) => file.endsWith('.md')).map((file) => 'docs/' + file),
		...readdirSync(resolve(directory, 'test/fixtures')).filter((name) => !name.startsWith('peer-compat-')).map((name) => 'test/fixtures/' + name + '/package.json').filter((file) => existsSync(resolve(directory, file)))];
	return {
		pkg: read('package.json'),
		lockedAdapter: packages['node_modules/' + ADAPTER],
		lockedExtensions: packages['node_modules/' + EXTENSIONS],
		lockedNative: packages['node_modules/' + ADAPTER + '/node_modules/' + NATIVE] ?? packages['node_modules/' + NATIVE],
		adapter: installed(ADAPTER),
		extensions: installed(EXTENSIONS),
		installedNative: native && installed(native).version,
		protocol: read('node_modules/' + ADAPTER + '/protocol.schema.json'),
		framework: { [KIT]: installed(KIT).version, svelte: installed('svelte').version },
		// Every upstream archive or tag that a guide or a fixture app installs.
		pinnedArchives: pinning.flatMap((file) => [...readFileSync(resolve(directory, file), 'utf8').matchAll(ARCHIVE)]
			.map((match) => ({ file, version: match[1] })))
	};
}

// Older adapters used a tagged archive. Bundled adapters declare the exact version.
function nativeVersion(adapter) {
	const spec = adapter.optionalDependencies?.[NATIVE];
	if (typeof spec !== 'string') return null;
	return /^https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v(\d+\.\d+\.\d+)\.tar\.gz$/.exec(spec)?.[1]
		?? /^github:uNetworking\/uWebSockets\.js#v(\d+\.\d+\.\d+)$/.exec(spec)?.[1]
		?? semver.valid(spec);
}

export function checkCompatibility(facts = readCompatibility(), specs = cli) {
	const { pkg, lockedAdapter, lockedExtensions, lockedNative, adapter, extensions, installedNative, protocol, framework, pinnedArchives } = facts;
	const errors = [];
	function accepts(label, version, range) {
		if (!range || !semver.satisfies(version, range)) errors.push(label + ' ' + range + ' does not admit ' + version);
	}

	const peer = pkg.peerDependencies?.[ADAPTER];
	const dev = pkg.devDependencies?.[EXTENSIONS];
	if (!semver.valid(pkg.version)) errors.push('Invalid Realtime package version ' + pkg.version);
	for (const [label, core, ext] of [['Locked', lockedAdapter, lockedExtensions], ['Installed', adapter, extensions]]) {
		accepts(label + ' adapter, Realtime peer', core.version, peer);
		accepts(label + ' extensions, development range', ext.version, dev);
		accepts(label + ' adapter, extensions peer', core.version, ext.peerDependencies?.[ADAPTER]);
		if (!core.engines?.node || core.engines.node !== pkg.engines?.node) errors.push(label + ' adapter engines.node differs from Realtime');
	}
	for (const [name, version] of Object.entries(framework)) {
		accepts(name + ' Realtime peer', version, pkg.peerDependencies?.[name]);
		accepts(name + ' adapter peer', version, adapter.peerDependencies?.[name]);
	}

	const tuple = adapter.installTuple;
	if (tuple?.schemaVersion !== 2 || !Number.isSafeInteger(tuple.wireProtocol) || tuple.wireProtocol < 1 ||
		protocol.$id !== 'urn:lantean-protocol:revision-' + tuple.wireProtocol) {
		errors.push('Installed adapter installTuple schema or wireProtocol disagrees with the shipped protocol');
	}
	for (const name of ['node', KIT, 'svelte']) {
		const range = name === 'node' ? adapter.engines?.node : adapter.peerDependencies?.[name];
		if (!range || !semver.validRange(range) || tuple?.requires?.[name] !== range) {
			errors.push('Installed adapter installTuple.requires.' + name + ' differs from its declared range');
		}
	}
	const kits = tuple?.tested?.[KIT];
	if (!Array.isArray(kits) || !kits.length || kits.some((version) => !semver.satisfies(version, adapter.peerDependencies?.[KIT]))) {
		errors.push('Installed adapter installTuple.tested must list SvelteKit versions within its peer range');
	}

	const native = nativeVersion(lockedAdapter);
	const installedPin = nativeVersion(adapter);
	if (!native || native !== lockedNative?.version) errors.push('Locked adapter and uWebSockets.js versions disagree');
	// A local adapter can change its archive before its next release. Check
	// the pair actually loaded by that adapter independently of the CLI lock.
	if (!installedPin || (installedNative && installedPin !== installedNative)) {
		errors.push('Installed adapter uWebSockets.js pin disagrees with the resolved package');
	}
	const expected = {
		SCAFFOLD_ADAPTER_SPEC: ADAPTER + '@' + lockedAdapter.version,
		SCAFFOLD_REALTIME_SPEC: pkg.name + '@' + pkg.version,
		SCAFFOLD_EXTENSIONS_SPEC: EXTENSIONS + '@' + (semver.validRange(dev) && semver.minVersion(dev)?.version),
		SCAFFOLD_UWS_SPEC: 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v' + native + '.tar.gz'
	};
	for (const [key, spec] of Object.entries(expected)) {
		if (specs[key] !== spec) errors.push('CLI ' + key + ' must install ' + spec + ', found ' + specs[key]);
	}
	for (const { file, version } of pinnedArchives) {
		if (version !== native) errors.push(file + ' installs uWebSockets.js ' + version + ', the locked adapter needs ' + native);
	}
	if (errors.length) throw new Error(errors.join('\n'));
}

if (isScriptEntry(import.meta.url)) {
	try {
		checkCompatibility();
		console.log('check-compatibility: installed packages and the installs of the CLI, the guides and the fixtures verified');
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
