import { live } from 'svelte-realtime/server';
import { adminOnly } from '../../lib/server/guards.js';

export const _guard = adminOnly;

export const secret = live(() => 'secret');
export const rows = live.stream('guarded:imported', () => ['secret'], { merge: 'latest' });
