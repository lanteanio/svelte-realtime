<script>
	import { onMount } from 'svelte';
	import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';
	import { document as sharedDocument } from '$live/gaps';
	let view = $state.raw(null);
	const ready = $derived(view?.synced === true);
	const value = $derived(view ? { map: view.map('fields').toJSON(), list: view.array('values').toJSON(), text: view.text('body').toString() } : null);
	onMount(() => {
		const name = new URL(location.href).searchParams.get('room');
		configure({ resumeGraceMs: 0 });
		view = sharedDocument.doc(name);
		window.__gapTest = {
			read: () => JSON.parse(JSON.stringify(value)),
			debug: () => ({ synced: view.synced, access: view.access, status: view.status, readOnly: view.readOnly }),
			edit(number) {
				view.transact(() => {
					view.map('fields').set('value', number);
					view.array('values').push(number);
					const text = view.text('body'); text.insert(text.length, String(number));
				});
				return JSON.parse(JSON.stringify(value));
			},
			markLocal() {
				view.map('fields').set('readerLocal', true);
				return JSON.parse(JSON.stringify(value));
			},
			resync: () => view.resync(),
			pause: () => simulateOffline(), resume: () => resumeOnline()
		};
		return () => { view.destroy(); delete window.__gapTest; };
	});
</script>

<h1>Document recovery</h1>
<output data-testid="ready">{ready ? 'ready' : 'loading'}</output>
<pre data-testid="doc">{JSON.stringify(value)}</pre>
