import { live } from 'svelte-realtime/server';
import { state } from '../lib/server/state.js';
import { token } from '../lib/server/environment.js';

let scheduledTicks = 0;
export const scheduled = live.cron('* * * * * *', 'compat:clock', () => { scheduledTicks++; });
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

let earlyLoads = 0;
// A latest stream above 512 entries keeps every frame that arrives before its
// first answer, so 1025 of them overflow the buffer and force a fresh snapshot.
export const early = live.stream('compat:early', ctx => {
	if (++earlyLoads > 1) return ['fresh snapshot'];
	for (let i = 0; i < 1025; i++) ctx.publish('compat:early', 'push', i);
	return ['first snapshot'];
}, { merge: 'latest', max: 2000 });

export const removed = live(() => 'original');
