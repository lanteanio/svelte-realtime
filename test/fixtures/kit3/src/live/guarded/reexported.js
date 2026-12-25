import { live } from 'svelte-realtime/server';

export { adminOnly as _guard } from '../../lib/server/guards.js';

export const secret = live(() => 'secret');
export const rows = live.stream('guarded:reexported', () => ['secret'], { merge: 'latest' });
