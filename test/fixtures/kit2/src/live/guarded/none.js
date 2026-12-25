import { live } from 'svelte-realtime/server';

export const secret = live(() => 'secret');
export const rows = live.stream('guarded:none', () => ['secret'], { merge: 'latest' });
