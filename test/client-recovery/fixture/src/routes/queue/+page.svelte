<script>
	import { onMount } from 'svelte';
	import { configure, simulateOffline, resumeOnline, createIndexedDbStore, clearOffline, pendingMutations, uploading, offlineCheckpoint, offlinePersistence, status } from 'svelte-realtime/client';
	import { items, queued, inspect } from '$live/gaps';
	let rows = $state([]), pending = $state(0), active = $state(false), ready = $state(false), settled = $state([]);
	onMount(() => {
		const parameters = new URL(location.href).searchParams;
		const name = parameters.get('room'), paused = parameters.get('offline') === '1';
		const durable = createIndexedDbStore(), committed = new Set(), waiters = new Set();
		let unreadable = false, failedReads = 0;
		const storage = { ...(parameters.has('delegate') ? {
			getAll: key => durable.getAll(key), delete: key => durable.delete(key), clear: key => durable.clear(key)
		} : durable), async keys(prefix) {
			if (unreadable) { failedReads++; throw new Error('Keys unavailable'); }
			return durable.keys(prefix);
		}, async put(key, value) {
			await durable.put(key, value);
			if (key.startsWith('q:') && value.args?.[0] === name) committed.add(value.args[1]);
			for (const check of [...waiters]) check();
		} };
		const failures = [];
		configure({ resumeGraceMs: 0, resumeMaxCursorAgeMs: 0, offline: {
			queue: true, persist: storage, persistKey: name, replay: 'concurrent',
			onReplayError(call, error) { failures.push({ code: error.code, details: error.details }); }
		} });
		if (paused) simulateOffline();
		const store = items(name);
		const offs = [store.subscribe(value => { if (Array.isArray(value)) rows = value; }),
			store.phase.subscribe(phase => { ready = paused || phase === 'attached'; }),
			pendingMutations.subscribe(value => { pending = value; }), uploading.subscribe(value => { active = value; })];
		window.__gapTest = {
			read: () => ({ rows: JSON.parse(JSON.stringify(rows)), pending, uploading: active, settled: JSON.parse(JSON.stringify(settled)), checkpoint: offlineCheckpoint(), persistence: offlinePersistence() }),
			queue(id, fail = false) {
				queued(name, id, fail).then(row => { settled = [...settled, { id, row }]; }, error => { settled = [...settled, { id, code: error.code }]; });
			},
			inspect: () => inspect(name),
			stored: () => durable.getAll('q:' + name + ':'),
			clear: () => clearOffline(),
			removeRows: () => durable.clear('q:' + name + ':'),
			failReads: () => { unreadable = true; },
			failures: () => failures,
			failedReads: () => failedReads,
			restoreReads: () => { unreadable = false; },
			waitPersisted(id, timeoutMs = 5000) {
				return new Promise((resolve, reject) => {
					const timer = setTimeout(() => { waiters.delete(check); reject(new Error('Actual IndexedDB commit missing: ' + id)); }, timeoutMs);
					function check() { if (committed.has(id)) { clearTimeout(timer); waiters.delete(check); resolve(); } }
					waiters.add(check); check();
				});
			},
			async pause() {
				simulateOffline();
				await new Promise((resolve, reject) => {
					let off;
					const timer = setTimeout(() => { off?.(); reject(new Error('Native connection did not pause')); }, 5000);
					off = status.subscribe(value => { if (value === 'disconnected') { clearTimeout(timer); queueMicrotask(() => off?.()); resolve(); } });
				});
			},
			resume: () => resumeOnline()
		};
		return () => { for (const off of offs) off(); delete window.__gapTest; };
	});
</script>

<h1>Offline recovery</h1>
<output data-testid="ready">{ready ? 'ready' : 'loading'}</output>
<output data-testid="pending">{pending}</output>
<output data-testid="uploading">{String(active)}</output>
<pre data-testid="rows">{JSON.stringify(rows)}</pre>
<pre data-testid="settled">{JSON.stringify(settled)}</pre>
