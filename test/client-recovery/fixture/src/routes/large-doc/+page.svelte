<script>
	import { onMount } from 'svelte';
	import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';
	import { largeDoc, seedLargeDoc } from '$live/gaps';

	let view = $state.raw(null);
	let mounted = $state(false);
	const ready = $derived(mounted ? 'ready' : 'loading');

	onMount(() => {
		const params = new URL(location.href).searchParams;
		const name = params.get('room');
		configure({ resumeGraceMs: 0 });
		window.__gapTest = {
			seed: (targetBytes) => seedLargeDoc(name, targetBytes),
			mount() {
				if (view) view.destroy();
				view = largeDoc.map(name);
			},
			read: () => ({
				synced: view?.synced ?? false,
				degraded: view?.degraded ?? false,
				size: view?.size ?? 0,
				first: view?.get('k0000') ?? null,
				small: view?.get('small') ?? null,
				tooBig: view?.has('tooBig') ?? false,
				lastRefusal: view?.lastRefusal ? JSON.parse(JSON.stringify(view.lastRefusal)) : null
			}),
			get: (key) => view?.get(key) ?? null,
			set: (key, value) => view.set(key, value),
			resync: () => view.resync(),
			pause: () => simulateOffline(),
			resume: () => resumeOnline()
		};
		mounted = true;
		return () => { view?.destroy(); delete window.__gapTest; };
	});
</script>

<h1>Large document recovery</h1>
<output data-testid="ready">{ready}</output>
<output data-testid="synced">{String(view?.synced ?? false)}</output>
<output data-testid="size">{String(view?.size ?? 0)}</output>
<output data-testid="refusal">{view?.lastRefusal?.code ?? ''}</output>
