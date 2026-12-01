import { randomUUID } from 'node:crypto';
import { live } from 'svelte-realtime/server';
import { state } from '../lib/server/state.js';
import { token } from '../lib/server/environment.js';

const clockInstance = randomUUID();
let scheduledTicks = 0;
function readClock() { return { instance: clockInstance, ticks: scheduledTicks }; }
export const clock = live.stream('compat:clock', readClock, { merge: 'set' });
export const clockState = live(() => readClock());
export const scheduled = live.cron('* * * * * *', 'compat:clock', () => { scheduledTicks++; return readClock(); });
export const cronTicks = live(() => scheduledTicks);

export const echo = live((_ctx, value) => ({ value, token, label: 'initial' }));
export const connection = live((ctx) => ctx.user?.id ?? null);
export const instance = live(() => state.instance);
export const counter = live.stream('compat:counter', () => state.count, { merge: 'set' });
export const increment = live((ctx, amount) => {
	state.count += amount;
	ctx.publish('compat:counter', 'set', state.count);
	return state.count;
});

export const removed = live(() => 'original');
