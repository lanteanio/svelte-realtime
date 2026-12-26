<script>
	import { onMount } from 'svelte';
	import '../lib/keys.js';
	import { counter, early, echo, increment } from '$live/counter';
	onMount(() => {
		window.compat = {
			echo, increment,
			async readEarly() {
				try { await early.attach(); return early.current; }
				finally { early.detach(); }
			}
		};
		return () => { delete window.compat; };
	});
</script>
<h1>Realtime compatibility</h1>
<p data-testid="counter">{counter.current === undefined ? 'connecting' : counter.current}</p>
