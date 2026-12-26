# Per-room alarms

A per-room alarm wakes the room once at a scheduled time, even if nobody is connected. Declare a stream (or room) with an `alarm` handler, then arm it imperatively from inside the room's handlers with `ctx.setAlarm(at)`:
<!-- doc-code: ambient names="live" -->
```js
export const currentDoc = live.stream('doc:current', loadDoc, {
  alarm: {
    // Stable across an RPC/export rename; stage before the first rename.
    id: 'document-archive',
    // Runs at the scheduled time with a fresh server ctx - even if every client
    // has disconnected. ctx.publish(event, data) targets this room.
    onAlarm: async (ctx) => {
      await archiveIfStale();
      ctx.publish('archived', { at: Date.now() });
    }
  }
});

// Inside any handler that runs with this room's ctx (the loader, a room action):
await ctx.setAlarm(Date.now() + 30 * 24 * 60 * 60 * 1000); // durable commit before return
const at = ctx.getAlarm(); // locally acknowledged timer, epoch-ms or null
await ctx.deleteAlarm();   // cancel the observed generation
```

Different from `live.cron` (which is recurring, schedule-based, and global): an alarm is **per-room**, **one-shot**, and set imperatively. The classic pattern is TTL-style cleanup - refresh the alarm on every write (`ctx.setAlarm(now + 30d)`); if it ever fires, the room has not been touched in 30 days, so clean it up.

Exactly one pending alarm per room: `setAlarm` replaces the previous one, and a re-`setAlarm` inside `onAlarm` re-arms it. A long horizon is fine - a multi-week alarm is chased to its deadline in capped timer hops, so it fires when you asked, not ~24 days early (the `setTimeout` ceiling).

## Keep alarms across restarts

By default alarms are in-memory: they survive the room going idle but not a restart, and only the [worker](clustering.md#what-each-worker-keeps-for-itself) that set one can move or cancel it. For durability across restarts and a single claim per scheduled attempt across a cluster, `configureAlarm({ store, leader })` plugs in a durable store + a leader gate (the same leader primitive cron uses).

The owning instance still fires precisely via its in-memory timer; the elected leader also runs a recovery poll that sweeps the store for alarms an instance left behind when it restarted before its timer ran, and fires those. For such an alarm the leader first loads the live modules that nobody has used on it yet, so it fires even if no browser has opened that stream or room. An atomic generation-checked claim prevents the two paths from starting the same attempt:

```js
// hooks.ws.js init - durable + cluster single-fire
import { configureAlarm } from 'svelte-realtime/server';
import { createAlarmStore } from 'svelte-adapter-uws-extensions/redis/alarm-store';
// or: import { createAlarmStore } from 'svelte-adapter-uws-extensions/postgres/alarm-store';

configureAlarm({
  store: createAlarmStore(client), // use a generation-aware store implementation
  leader: () => leader.isLeader(),  // the same leader primitive cron uses
  pollMs: 15000                     // recovery-poll cadence (optional, default 15s)
});
```

Await both scheduling and cancellation: storage failures and superseded writes reject their promises. `getAlarm()` reads the locally acknowledged timer. The [durable store contract](durable-alarms.md) requires ordered generations and retained executions: failures remain inspectable for explicit retry, using `ctx.alarm.idempotencyKey` across attempts.

Upgrade legacy stores and migrate rows together with the runtime. The alarm fires with a server context (no `ctx.ws`, no `ctx.user`) - load any state you need inside `onAlarm`. Its persisted tenant scope restores `ctx.tenantId` and every scoped helper without calling the tenant resolver with a missing user. Requires `setCronPlatform(platform)` to be wired (the same capture cron uses).

Give every durable alarm a stable `alarm.id` before renaming its stream RPC path; [renaming an alarmed stream](durable-alarms.md#renaming-an-alarmed-stream) covers the rollout.

## Late delivery

A durable alarm can fire late - a restart-recovered alarm arbitrarily so. Inside `onAlarm`, `ctx.alarm` says exactly how the fire happened: `{ at, firedAt, lateMs, recovered, generation, attempt, idempotencyKey }` - the deadline, execution time, lateness, recovery origin, and durable retry identity.

An early timer waits until the wall clock reaches `at`. Each worker checks for wall-clock steps once a second while it has pending alarms and adjusts local timers, including timers installed while the clock was set back. If the clock moves back below `at` during a durable claim, `firedAt` uses the time when the worker observed the alarm was due.

In-memory alarms use null generation/key and attempt one; durable attempts share the key described in the [store contract](durable-alarms.md). For handlers where a late fire would be wrong rather than merely delayed (an auction close, a game round end), declare a misfire threshold and stale fires are skipped declaratively - the alarm is consumed, never run:
<!-- doc-code: ambient names="live" -->
```js
export const currentAuction = live.stream('auction:current', loadAuction, {
  alarm: {
    id: 'auction-close',
    onAlarm: async (ctx) => {
      // ctx.alarm.lateMs is available here for finer-grained decisions
      await closeAuction(ctx);
    },
    misfireMs: 60000 // fired more than 60s past its deadline -> skip, don't close a long-dead auction
  }
});
```

The default (no `misfireMs`) keeps fire-when-late, which is right for TTL cleanup and reminders - late is still useful.
