import { live } from 'svelte-realtime/server';

// A shared text per note for the text field e2e tests. Notes whose ID starts
// with "locked" are read-only.
export const notes = live.doc({
	topic: (ctx, noteId) => 'note:' + noteId,
	guard: (ctx, noteId) => ({ read: true, write: !noteId.startsWith('locked') })
});
