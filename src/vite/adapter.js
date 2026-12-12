// @ts-check
const providers = new Map([
	['adapter-uws', 'svelte-adapter-uws'],
	['adapter-ws', 'svelte-adapter-ws'],
	['adapter-bunserve', 'svelte-adapter-bunserve']
]);

/**
 * Use the active configuration. Installed packages are irrelevant to selection.
 * The Kit 2 plugin exposes the full config and Kit 3 exposes the Kit options.
 * @param {any[]} plugins
 * @param {boolean} building
 */
export function activeAdapter(plugins, building) {
	const active = new Set();
	let kit = false;
	let adapterPlugin = false;
	for (const plugin of plugins) {
		if (!plugin) continue;
		if (plugin.name === 'vite-plugin-sveltekit-setup') {
			if (kit) throw new Error('[svelte-realtime] Expected exactly one active SvelteKit adapter configuration.');
			kit = true;
			const options = plugin.api?.options;
			const name = (options?.kit ?? options)?.adapter?.name;
			const provider = providers.get(name);
			if (provider) active.add(provider);
			else if (building) throw new Error('[svelte-realtime] Expected exactly one supported SvelteKit adapter. Received ' +
				(name || 'no adapter') + '. Choose adapter-uws, adapter-ws or adapter-bunserve.');
		}
		if (plugin.name === 'svelte-adapter-uws' || plugin.name === 'svelte-adapter-ws' || plugin.name === 'svelte-adapter-bunserve') {
			if (adapterPlugin) throw new Error('[svelte-realtime] Expected exactly one active WebSocket adapter plugin.');
			adapterPlugin = true;
			active.add(plugin.name);
		}
	}
	if (active.size > 1 || (kit && building && active.size !== 1)) {
		throw new Error('[svelte-realtime] Expected exactly one active WebSocket adapter. Check the SvelteKit adapter and Vite plugin. Found ' + [...active].join(', '));
	}
	return active.values().next().value;
}

/** @param {any[]} plugins @returns {Promise<any[]>} */
export async function flattenPlugins(plugins) {
	const flat = (await Promise.all(plugins)).flat();
	return flat.some(p => Array.isArray(p) || p?.then) ? flattenPlugins(flat) : flat;
}
