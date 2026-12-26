<script>
	import { onMount } from 'svelte';
	import '../lib/keys.js';
	import { counter, echo, increment } from '$live/counter';
	onMount(() => {
		window.compat = { echo, increment };
		return () => { delete window.compat; };
	});
</script>
<h1>Realtime compatibility</h1>
<p data-testid="counter">{counter.current === undefined ? 'connecting' : counter.current}</p>
