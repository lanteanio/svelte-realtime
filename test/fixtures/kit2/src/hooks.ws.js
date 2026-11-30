import { realtime } from 'svelte-realtime/server';
export const { message, close, unsubscribe, shutdown } = realtime();
export function upgrade() { return { id: 'compatibility-test' }; }
