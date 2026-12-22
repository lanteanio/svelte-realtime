import { live } from 'svelte-realtime/server';

// A shared text per note for the text field e2e tests. The user "reader" may
// not write, "stranger" may not open it.
export const notes = live.doc({
	topic: (ctx, noteId) => 'note:' + noteId,
	guard: ({ user }) => user.id !== 'stranger' && { read: true, write: user.id !== 'reader' }
});
