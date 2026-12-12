<script>
	import { onMount } from 'svelte';
	import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';
	import { board } from '$live/gaps';
	let ready = $state(false);
	let presence = $state([]);
	let cursors = $state([]);
	let view = $state.raw(null);
	const others = $derived(view ? view.others.map(entry => entry.key).sort() : []);
	const projectedCursors = $derived(view ? view.cursors.map(entry => ({ key: entry.key, x: entry.x, y: entry.y })).sort((a, b) => a.key.localeCompare(b.key)) : []);
	const typing = $derived(view ? [...view.typing].sort() : []);
	onMount(() => {
		const name = new URL(location.href).searchParams.get('room');
		const actor = decodeURIComponent(document.cookie.split('; ').find(value => value.startsWith('actor='))?.slice(6) || 'reader');
		configure({ resumeGraceMs: 0, resumeMaxCursorAgeMs: 0 });
		board.identify(actor); view = board.room(name);
		const data = board.data(name), roster = board.presence(name), positions = board.cursors(name);
		const phases = new Map();
		const offs = [roster.subscribe(value => { if (Array.isArray(value)) presence = value; }),
			positions.subscribe(value => { if (Array.isArray(value)) cursors = value; })];
		for (const [key, store] of [['data', data], ['presence', roster], ['cursors', positions]]) {
			offs.push(store.phase.subscribe(phase => { phases.set(key, phase); ready = phases.size === 3 && [...phases.values()].every(value => value === 'attached'); }));
		}
		window.__gapTest = {
			read: () => ({ presence: JSON.parse(JSON.stringify(presence)), cursors: JSON.parse(JSON.stringify(cursors)), others: [...others], projectedCursors: [...projectedCursors], typing: [...typing] }),
			typing: on => view.setTyping(on),
			move: (x, y) => view.move({ x, y }),
			pause: () => simulateOffline(), resume: () => resumeOnline(),
			leave: () => view.destroy()
		};
		return () => { for (const off of offs) off(); view.destroy(); delete window.__gapTest; };
	});
</script>

<h1>Room recovery</h1>
<output data-testid="ready">{ready ? 'ready' : 'loading'}</output>
<pre data-testid="presence">{JSON.stringify(presence.map(entry => entry.key).sort())}</pre>
<pre data-testid="others">{JSON.stringify(others)}</pre>
<pre data-testid="typing">{JSON.stringify(typing)}</pre>
<pre data-testid="cursors">{JSON.stringify(projectedCursors)}</pre>
