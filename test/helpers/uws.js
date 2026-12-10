// The adapter may ship uWebSockets.js as its own nested dependency, so a real
// server is available when either the adapter or the project can load it.
import { createRequire } from 'node:module';

/** @returns {Promise<any>} the uWebSockets.js module, or null when neither can load it */
export async function loadUws() {
	try {
		const fromAdapter = createRequire(createRequire(import.meta.url).resolve('svelte-adapter-uws/package.json'));
		return fromAdapter('uWebSockets.js');
	} catch {}
	try {
		return (await import('uWebSockets.js')).default;
	} catch {
		return null;
	}
}
