import { live, guard } from 'svelte-realtime/server';

type Check = (ctx: any) => unknown;
export const _guard: Check = guard((ctx) => ctx.user.role === 'admin');

export const secret = live(() => 'secret');
export const rows = live.stream('guarded:annotated', () => ['secret'], { merge: 'latest' });
