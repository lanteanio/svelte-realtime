<script>
	import { page } from '$app/state';
	import { notes } from '$live/notes';
	import Note from './Note.svelte';

	const noteId = $derived(page.url.searchParams.get('id'));
	const doc = $derived(notes.doc(noteId));
	const body = $derived(doc.text('body'));
	$effect(() => {
		const current = doc;
		return () => current.destroy();
	});
</script>

<!-- Note.svelte is the text field example of docs/shared-documents.md. -->
<Note {noteId} />
<!-- The shared value can change while the field still shows a composition. -->
<output hidden>{body.value}</output>
