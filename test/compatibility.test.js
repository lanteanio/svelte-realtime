import { describe, expect, it } from 'vitest';
import semver from 'semver';
import * as cli from '../src/cli-utils.js';
import { checkCompatibility, readCompatibility } from '../scripts/check-compatibility.js';

const adapter = 'svelte-adapter-uws';
const extensions = 'svelte-adapter-uws-extensions';
const kit = '@sveltejs/kit';
const native = 'uWebSockets.js';
const actual = readCompatibility();
const next = (version) => semver.inc(version, semver.prerelease(version) ? 'prerelease' : 'patch');

describe('package compatibility', () => {
	it('checks the installed packages and the CLI install against the dependency lock', () => {
		expect(() => checkCompatibility()).not.toThrow();
	});

	it('allows a new Realtime release without updating the adapter', () => {
		const facts = structuredClone(actual);
		facts.pkg.version = next(facts.pkg.version);
		const specs = { ...cli, SCAFFOLD_REALTIME_SPEC: facts.pkg.name + '@' + facts.pkg.version };
		expect(() => checkCompatibility(facts, specs)).not.toThrow();
		expect(() => checkCompatibility(facts)).toThrow('SCAFFOLD_REALTIME_SPEC');
	});

	it('allows compatible sibling builds without silently changing the CLI install', () => {
		const facts = structuredClone(actual);
		facts.adapter.version = next(facts.lockedAdapter.version);
		facts.extensions.version = next(facts.lockedExtensions.version);
		facts.installedNative = next(facts.lockedNative.version);
		facts.adapter.optionalDependencies[native] = facts.installedNative;
		expect(() => checkCompatibility(facts)).not.toThrow();
		const specs = { ...cli, SCAFFOLD_ADAPTER_SPEC: adapter + '@' + facts.adapter.version };
		expect(() => checkCompatibility(facts, specs)).toThrow('SCAFFOLD_ADAPTER_SPEC');
	});

	it('checks a local adapter against its own native archive before the version bump', () => {
		const facts = structuredClone(actual);
		facts.adapter.version = facts.lockedAdapter.version;
		facts.installedNative = next(facts.lockedNative.version);
		facts.adapter.optionalDependencies[native] = 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v' +
			facts.installedNative + '.tar.gz';
		expect(() => checkCompatibility(facts)).not.toThrow();
		facts.installedNative = facts.lockedNative.version;
		expect(() => checkCompatibility(facts)).toThrow('Installed adapter uWebSockets.js');
	});

	it('applies npm prerelease range rules to the adapter peer', () => {
		const facts = structuredClone(actual);
		facts.pkg.peerDependencies[adapter] = '^1.0.0-alpha.1';
		facts.adapter.version = '1.0.1-next.0';
		expect(() => checkCompatibility(facts)).toThrow(/Installed adapter, Realtime peer .* does not admit 1.0.1-next.0/);
	});

	it.each([
		['Locked adapter, Realtime peer', ({ pkg, lockedAdapter }) => { pkg.peerDependencies[adapter] = '>' + lockedAdapter.version; }],
		['Installed extensions, development range', ({ pkg, extensions: ext }) => { pkg.devDependencies[extensions] = '>' + ext.version; }],
		['Installed adapter, extensions peer', (facts) => { facts.extensions.peerDependencies[adapter] = '>' + facts.adapter.version; }],
		['Locked adapter, extensions peer', (facts) => { facts.lockedExtensions.peerDependencies[adapter] = '>' + facts.lockedAdapter.version; }],
		['engines.node', ({ pkg }) => { pkg.engines.node = '<1'; }],
		['svelte adapter peer', (facts) => { facts.adapter.peerDependencies.svelte = '<1'; }],
		['@sveltejs/kit Realtime peer', ({ pkg }) => { pkg.peerDependencies[kit] = '<1'; }],
		['installTuple schema', (facts) => { facts.adapter.installTuple.schemaVersion++; }],
		['wireProtocol', (facts) => { facts.adapter.installTuple.wireProtocol++; }],
		['installTuple.requires.node', (facts) => { facts.adapter.installTuple.requires.node = '<1'; }],
		['installTuple.requires.svelte', (facts) => { facts.adapter.installTuple.requires.svelte = '<1'; }],
		['installTuple.requires.@sveltejs/kit', (facts) => { facts.adapter.installTuple.requires[kit] = '<1'; }],
		['installTuple.tested', (facts) => { facts.adapter.installTuple.tested[kit] = ['0.0.0']; }],
		['uWebSockets.js', (facts) => { facts.adapter.optionalDependencies[native] = 'latest'; }],
		['Installed adapter uWebSockets.js', (facts) => { facts.installedNative = '0.0.0'; }],
		['uWebSockets.js', (facts) => { facts.lockedNative.version = semver.inc(facts.lockedNative.version, 'patch'); }]
	])('rejects incompatible %s', (message, change) => {
		const facts = structuredClone(actual);
		change(facts);
		expect(() => checkCompatibility(facts)).toThrow(message);
	});

	it('accepts a tagged native archive for the same version', () => {
		const facts = structuredClone(actual);
		facts.adapter.optionalDependencies[native] = 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v' +
			(facts.installedNative ?? facts.lockedNative.version) + '.tar.gz';
		expect(() => checkCompatibility(facts)).not.toThrow();
	});

	it('names every place that a new uWebSockets.js version of the adapter has to reach', () => {
		const facts = structuredClone(actual);
		expect(facts.pinnedArchives.map(({ file }) => file).sort()).toEqual(['docs/manual-setup.md', ...['kit2', 'kit2-vite5', 'kit3'].map((name) => `test/fixtures/${name}/package.json`)].sort());
		const version = semver.inc(facts.lockedNative.version, 'minor');
		facts.lockedNative.version = version;
		facts.lockedAdapter.optionalDependencies[native] = 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v' + version + '.tar.gz';
		expect(() => checkCompatibility(facts)).toThrow(/SCAFFOLD_UWS_SPEC[^]*docs\/manual-setup\.md installs uWebSockets\.js[^]*fixtures\/kit2\/[^]*fixtures\/kit3\//);
	});

	it.each(['SCAFFOLD_ADAPTER_SPEC', 'SCAFFOLD_REALTIME_SPEC', 'SCAFFOLD_EXTENSIONS_SPEC', 'SCAFFOLD_UWS_SPEC'])(
		'refuses a stale CLI %s', (key) => {
			expect(() => checkCompatibility(actual, { ...cli, [key]: 'latest' })).toThrow(key);
		}
	);
});
