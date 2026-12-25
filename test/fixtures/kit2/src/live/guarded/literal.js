import { live, guard } from 'svelte-realtime/server';

export const _guard = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');

export const secret = live(() => 'secret');
export const rows = live.stream('guarded:literal', () => ['secret'], { merge: 'latest' });
