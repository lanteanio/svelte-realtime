import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import adapter from './adapter.js';

export default defineConfig({
	plugins: [sveltekit({ adapter }), uws(), realtime({ crdt: { reconcileIntervalMs: 10000 } })],
	resolve: { dedupe: ['svelte-adapter-uws'] }
});
