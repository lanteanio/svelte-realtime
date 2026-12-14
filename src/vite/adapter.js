// @ts-check
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const providers = new Map([
	['adapter-uws', 'svelte-adapter-uws'],
	['adapter-ws', 'svelte-adapter-ws'],
	['adapter-bunserve', 'svelte-adapter-bunserve']
]);

/** @param {unknown} value */
function legacyAdapterName(value) {
	if (typeof value !== 'string') return;
	try {
		const name = JSON.parse(value);
		if (typeof name === 'string') return name;
	} catch { /* Invalid definitions count as a missing adapter. */ }
}

/**
 * Use the active configuration. Installed packages are irrelevant to selection.
 * Kit 2.62+ exposes the full config and Kit 3 exposes the Kit options.
 * @param {any[]} plugins
 * @param {boolean} building
 * @param {{ pending?: boolean, define?: Record<string, unknown>, root?: string }} [config]
 */
export function activeAdapter(plugins, building, { pending = false, define, root } = {}) {
	const active = new Set();
	let kit = false;
	let name;
	let adapterPlugin = false;
	for (const plugin of plugins) {
		if (!plugin) continue;
		if (plugin.name === 'vite-plugin-sveltekit-setup') {
			if (kit) throw new Error('[svelte-realtime] Expected exactly one active SvelteKit adapter configuration.');
			kit = true;
			const options = plugin.api?.options;
			// Earlier Kit 2 releases expose the adapter only as a build define.
			// Their config hook can run after ours, so select aliases using the
			// adapter plugin first and verify against Kit in configResolved.
			if (!options && (pending || !building)) continue;
			name = options
				? (options.kit ?? options).adapter?.name
				: legacyAdapterName(define?.__SVELTEKIT_ADAPTER_NAME__);
			const provider = providers.get(name);
			if (provider) active.add(provider);
		}
		if (plugin.name === 'svelte-adapter-uws' || plugin.name === 'svelte-adapter-ws' || plugin.name === 'svelte-adapter-bunserve') {
			if (adapterPlugin) throw new Error('[svelte-realtime] Expected exactly one active WebSocket adapter plugin.');
			adapterPlugin = true;
			active.add(plugin.name);
		}
	}
	if (active.size > 1) {
		throw new Error('[svelte-realtime] Expected exactly one active WebSocket adapter. Check the SvelteKit adapter and Vite plugin. Found ' + [...active].join(', '));
	}
	// A renamed wrapper or a separate HTTP adapter supplies no WebSocket
	// provider signal. Keep the published uWS default unless a plugin chose
	// another provider. Check availability only after Vite resolved the root.
	if (kit && building && !active.size) {
		if (!pending && root) {
			try { createRequire(resolve(root, 'package.json')).resolve('svelte-adapter-uws/client'); }
			catch {
				throw new Error('[svelte-realtime] SvelteKit configured ' + (name || 'no adapter') +
					'. Install svelte-adapter-uws for the default WebSocket provider or add svelte-adapter-ws/vite or svelte-adapter-bunserve/vite beside realtime().');
			}
		}
		return 'svelte-adapter-uws';
	}
	return active.values().next().value;
}

/** @param {any[]} plugins @returns {Promise<any[]>} */
export async function flattenPlugins(plugins) {
	const flat = (await Promise.all(plugins)).flat();
	return flat.some(p => Array.isArray(p) || p?.then) ? flattenPlugins(flat) : flat;
}
