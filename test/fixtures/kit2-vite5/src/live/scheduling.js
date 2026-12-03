import { randomUUID } from 'node:crypto';
import { introspect, live } from 'svelte-realtime/server';

const instance = randomUUID();
let ticks = 0;
export const scheduled = live.cron('* * * * * *', 'compat:independent-clock', () => { ticks++; });
export const status = live(() => ({
	instance,
	ticks,
	jobs: introspect().cron.jobs,
	extraTicks: globalThis.__kitCompatExtraCronTicks || 0
}));
