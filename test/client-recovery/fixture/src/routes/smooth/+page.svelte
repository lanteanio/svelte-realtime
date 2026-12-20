<script>
	import { onMount } from 'svelte';
	import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';
	import { motion, inspect } from '$live/gaps';
	import { applyMotion } from '../../lib/motion.js';
	let view = $state.raw(null);
	let events = $state([]);
	// The channel's identity is imperative; rendered local/remote frames are
	// the public reactive signal that makes a completed sync observable here.
	const ready = $derived.by(() => {
		if (!view) return false;
		void view.local; void view.remote;
		return typeof view.self === 'string';
	});
	const remote = $derived(view ? [...view.remote].map(([key, state]) => ({ key, x: state.x, y: state.y, score: state.score })).sort((a, b) => a.key.localeCompare(b.key)) : []);
	const local = $derived(view?.local || null);
	onMount(() => {
		const name = new URL(location.href).searchParams.get('room');
		configure({ resumeGraceMs: 0 });
		view = motion.smooth(name, { initial: { x: 0, y: 0, score: 0 }, apply: applyMotion,
			interpolationMs: 0, extrapolateMs: 0, resumeEaseMs: 0 });
		const off = view.onEvent(event => { events = [...events, event]; });
		window.__gapTest = {
			read: () => ({ self: view.self, local: JSON.parse(JSON.stringify(local)), remote: JSON.parse(JSON.stringify(remote)), events: JSON.parse(JSON.stringify(events)) }),
			debug: () => ({ self: view?.self, status: view?.status, overflowed: view?.overflowed, stalled: view?.stalled }),
			command: (dx, effect) => view.command({ dx, effect }),
			resync: () => view.resync(),
			pause: () => simulateOffline(), resume: () => resumeOnline(),
			async barrier() { await inspect(name); await new Promise(resolve => requestAnimationFrame(resolve)); return JSON.parse(JSON.stringify(remote)); }
		};
		return () => { off(); view.destroy(); delete window.__gapTest; };
	});
</script>

<h1>Smooth recovery</h1>
<output data-testid="ready">{ready ? 'ready' : 'loading'}</output>
<pre data-testid="remote">{JSON.stringify(remote)}</pre>
<pre data-testid="local">{JSON.stringify(local)}</pre>
<pre data-testid="events">{JSON.stringify(events)}</pre>
<pre data-testid="event-values">{JSON.stringify(events.map(event => event.data.value))}</pre>
