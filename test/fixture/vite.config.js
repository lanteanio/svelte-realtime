import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import adapter from './adapter.js';

export default defineConfig({
	cacheDir: process.env.REALTIME_CHAOS_FIXTURE ? process.env.REALTIME_CHAOS_FIXTURE + '/.vite' : undefined,
	// The linked package finds its own copies of these in the repository. Two
	// adapter clients open two sockets, and documents then miss live updates.
	resolve: { dedupe: ['svelte', 'svelte-adapter-uws', 'yjs'] },
	// Found only after the first page has loaded, it would reload that page.
	optimizeDeps: { include: ['yjs'] },
	plugins: [sveltekit({ adapter }), uws(), realtime()]
});
