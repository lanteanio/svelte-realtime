<script>
	import { onMount } from 'svelte';
	import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';
	import { items, journal, append, timeline, whole, emit, write, remove, inspect, expire } from '$live/gaps';

	let rows = $state([]);
	let ready = $state(false);
	onMount(() => {
		const parameters = new URL(location.href).searchParams;
		const name = parameters.get('room');
		const kind = parameters.get('kind') || 'crud';
		configure({ resumeGraceMs: Number(parameters.get('grace') || 0), resumeMaxCursorAgeMs: Number(parameters.get('age') || 0) });
		const store = kind === 'journal' ? journal(name) : kind === 'latest' ? timeline(name) : kind === 'set' ? whole(name) : items(name);
		const predicates = new Set();
		const receive = value => {
			rows = value;
			for (const check of [...predicates]) check();
		};
		let off = store.subscribe(receive);
		const phaseOff = store.phase.subscribe(phase => { ready = phase === 'attached'; });
		window.__gapTest = {
			read: () => JSON.parse(JSON.stringify(rows)),
			write: (id, value) => kind === 'journal' ? append(name, id) : kind === 'crud' ? write(name, id, value) : emit(name, kind, id, value),
			remove: id => remove(name, id),
			inspect: () => inspect(name),
			expire: id => expire(name, id),
			pause: () => simulateOffline(),
			resume: () => resumeOnline(),
			pauseView: () => { off?.(); off = null; },
			resumeView: () => { off ||= store.subscribe(receive); },
			waitRows(expected, timeoutMs = 5000) {
				return new Promise((resolve, reject) => {
					const timer = setTimeout(() => { predicates.delete(check); reject(new Error('Authoritative rows did not arrive: ' + JSON.stringify(rows))); }, timeoutMs);
					function check() {
						if (JSON.stringify(rows) !== JSON.stringify(expected)) return;
						clearTimeout(timer); predicates.delete(check); resolve(JSON.parse(JSON.stringify(rows)));
					}
					predicates.add(check); check();
				});
			}
		};
		return () => { phaseOff(); off?.(); delete window.__gapTest; };
	});
</script>

<h1>Client recovery</h1>
<output data-testid="ready">{ready ? 'ready' : 'loading'}</output>
<pre data-testid="rows">{JSON.stringify(rows)}</pre>
