import { guard, live } from 'svelte-realtime/server';
// The index passes this file on, so the two need each other.
import { format } from '../lib/index.js';

export const _guard = guard(ctx => { if (!ctx.user) throw new Error('Sign in first'); });
export const list = live(async () => format(1));
export const feed = live.stream('compat:boards', async () => []);
