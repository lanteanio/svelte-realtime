import { live } from 'svelte-realtime/server';
import { state } from '../lib/server/state.js';
import { token } from '../lib/server/environment.js';

const cronSlots = (globalThis.__kitCompatCronSlots ??= { sec: Object.create(null), min: Object.create(null) });
let scheduledTicks = 0;
export const scheduled = live.cron('* * * * * *', 'compat:clock', () => { scheduledTicks++; });
// Use a 2-second 6-field schedule for slot collision auditing so a legitimate
// tick finishing a few ms past a second boundary cannot collide with the next
// scheduled tick, while any same-slot reload double-fire still records count 2.
export const biSecondScheduled = live.cron('*/2 * * * * *', 'compat:audit-clock', () => {
	const slot = String(Math.floor(Date.now() / 1000));
	cronSlots.sec[slot] = (cronSlots.sec[slot] || 0) + 1;
});
export const minuteScheduled = live.cron('* * * * *', 'compat:minute-clock', () => {
	const now = Date.now(), slot = Math.floor(now / 60000), runs = cronSlots.min;
	// A server that starts in the last second of a minute can run the job for that
	// minute in its last millisecond. The clock already reads the next one here.
	if (now % 60000 < 50 && runs[slot] === 1 && !runs[slot - 1]) runs[slot - 1] = 1;
	else runs[slot] = (runs[slot] || 0) + 1;
});
export const cronTicks = live(() => scheduledTicks);
export const onReloadEffect = live.effect(['compat:reload-effect'], () => {
	globalThis.__kitCompatEffectCalls = (globalThis.__kitCompatEffectCalls || 0) + 1;
});
export const triggerEffect = live((ctx) => {
	const before = globalThis.__kitCompatEffectCalls || 0;
	ctx.publish('compat:reload-effect', 'set', { ts: Date.now() });
	return { before };
});
export const reloadAudit = live(() => ({
	effectCalls: globalThis.__kitCompatEffectCalls || 0,
	maxSecSlot: Math.max(0, ...Object.values(cronSlots.sec)),
	maxMinSlot: Math.max(0, ...Object.values(cronSlots.min)),
	secSlotCount: Object.keys(cronSlots.sec).length,
	minSlotCount: Object.keys(cronSlots.min).length
}));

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
