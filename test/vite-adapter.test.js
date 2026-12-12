import { describe, expect, it } from 'vitest';
import { resolveConfig } from 'vite';
import realtime from '../src/vite.js';
import { activeAdapter } from '../src/vite/adapter.js';
import pkg from '../package.json' with { type: 'json' };

function kit(name, modern = false) {
	const options = { adapter: name ? { name } : undefined };
	return { name: 'vite-plugin-sveltekit-setup', api: { options: modern ? options : { kit: options } } };
}

function legacyBuild(provider, definition, setup = { name: 'vite-plugin-sveltekit-setup' }) {
	return resolveConfig({
		configFile: false,
		logLevel: 'silent',
		plugins: [
			// Earlier Kit 2 versions can run this hook after realtime's pre hook.
			{ ...setup, config: () => ({ define: { __SVELTEKIT_ADAPTER_NAME__: definition } }) },
			{ name: provider },
			realtime({ devtools: false, typedImports: false })
		],
		build: { ssr: true }
	}, 'build');
}

describe('SvelteKit adapter choice', () => {
	it.each(['uws', 'ws', 'bunserve'])('verifies the %s plugin against the resolved Kit 2 build define before 2.62', async suffix => {
		const provider = 'svelte-adapter-' + suffix;
		const config = await legacyBuild(provider, JSON.stringify('adapter-' + suffix));
		const source = 'svelte-adapter-uws/client';
		const alias = config.resolve.alias.find(({ find }) => find instanceof RegExp && find.test(source));
		expect(alias ? source.replace(alias.find, alias.replacement) : source).toBe(provider + '/client');
	});

	it.each([undefined, 'adapter-uws', '"adapter-auto"', '"adapter-ws"'])('rejects invalid or conflicting Kit 2 build define %s', async definition => {
		await expect(legacyBuild('svelte-adapter-uws', definition)).rejects.toThrow(/exactly one/);
	});

	it('keeps exposed Kit options authoritative when the adapter is missing', async () => {
		await expect(legacyBuild('svelte-adapter-uws', '"adapter-uws"', kit(undefined))).rejects.toThrow(/no adapter/);
	});

	it.each(['uws', 'ws', 'bunserve'])('matches the %s plugin in both Kit config shapes', async suffix => {
		const provider = 'svelte-adapter-' + suffix;
		expect(pkg.peerDependenciesMeta[provider].optional).toBe(true);
		for (const modern of [false, true]) {
			const setup = kit('adapter-' + suffix, modern);
			expect(activeAdapter([setup], true)).toBe(provider);
			const plugin = realtime({ devtools: false, typedImports: false });
			const config = await resolveConfig({
				configFile: false,
				logLevel: 'silent',
				plugins: [Promise.resolve([setup]), [{ name: provider }], plugin],
				build: { ssr: true }
			}, 'build');
			const aliases = config.resolve.alias;
			for (const entry of ['/client', '/platform-contract', '/plugins/replay', '/plugins/crdt/channel', '/plugins/smooth/random']) {
				const source = 'svelte-adapter-uws' + entry;
				const alias = aliases.find(({ find }) => find instanceof RegExp && find.test(source));
				expect(alias ? source.replace(alias.find, alias.replacement) : source).toBe(provider + entry);
			}
			if (suffix !== 'uws') {
				expect(config.ssr.noExternal).toContain('svelte-realtime');
				expect(aliases.some(({ find }) => find instanceof RegExp && find.test('svelte-adapter-uws-extensions/redis'))).toBe(false);
			}
		}
	});

	it.each([
		[kit(undefined)],
		[kit('adapter-auto')],
		[kit('adapter-ws'), { name: 'svelte-adapter-uws' }],
		[kit('adapter-bunserve'), kit('adapter-ws')],
		[kit('adapter-ws'), { name: 'svelte-adapter-ws' }, { name: 'svelte-adapter-ws' }]
	])('rejects missing, unsupported or conflicting build configuration %#', async (...plugins) => {
		await expect(resolveConfig({
			configFile: false,
			logLevel: 'silent',
			plugins: [...plugins, realtime()]
		}, 'build')).rejects.toThrow(/exactly one/);
	});
});
