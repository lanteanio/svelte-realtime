<script>
	import { page } from '$app/state';
	import Note from './Note.svelte';
</script>

<!-- Note.svelte is the text field example of docs/shared-documents.md. -->
<Note noteId={page.url.searchParams.get('id')} />
