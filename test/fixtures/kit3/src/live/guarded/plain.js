import { live, LiveError } from 'svelte-realtime/server';

export function _guard(ctx) {
	if (ctx.user.role !== 'admin') throw new LiveError('FORBIDDEN', 'Admins only');
}

export const secret = live(() => 'secret');
export const rows = live.stream('guarded:plain', () => ['secret'], { merge: 'latest' });
