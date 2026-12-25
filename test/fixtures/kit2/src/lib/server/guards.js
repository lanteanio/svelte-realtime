import { guard } from 'svelte-realtime/server';
export const adminOnly = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');
