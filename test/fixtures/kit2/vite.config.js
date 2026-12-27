import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
export default defineConfig({
	plugins: [sveltekit(), uws(), realtime({ devtools: process.env.KIT_COMPAT_DEVTOOLS !== 'false' })],
	// Kit 2.22 imports devalue late. Bundle it before the first page loads
	// so Vite keeps the same dependency URLs during hydration.
	optimizeDeps: { include: ['devalue'] },
	// Both SSR optimizer entries below resolve to the same CommonJS file.
	// Discovering the second entry later makes Vite rewrite their shared chunk.
	...(process.env.KIT_COMPAT_SSR_CACHE ? {
		cacheDir: process.env.KIT_COMPAT_SSR_CACHE,
		ssr: { noExternal: ['svelte-realtime', 'picocolors'], optimizeDeps: { include: ['picocolors'], noDiscovery: false } }
	} : {}),
	resolve: { dedupe: ['svelte', 'svelte-adapter-uws'] }
});
