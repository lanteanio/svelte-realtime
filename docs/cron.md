# Cron scheduling

Use `live.cron()` to run server-side functions on a schedule and publish results to a topic.

```js
import { live } from 'svelte-realtime/server';

export const refreshStats = live.cron('*/5 * * * *', 'stats', async () => {
  return { users: await db.users.count(), orders: await db.orders.todayCount() };
});
```

The cron function publishes its return value as a `set` event on the given topic. Pair it with a `merge: 'set'` stream:
<!-- doc-code: ambient names="live" -->
```js
export const stats = live.stream('stats', async (ctx) => {
  return db.stats();
}, { merge: 'set' });
```

The function receives a `ctx` object with `publish`, `throttle`, `debounce`, and `signal` - the same helpers available in RPC handlers (minus `user` and `ws`, since cron runs outside a connection). Use `ctx.publish` for fine-grained control, e.g. publishing individual `created`/`deleted` events on a crud stream:
<!-- doc-code: ambient names="live" -->
```js
export const cleanup = live.cron('0 * * * *', 'boards', async (ctx) => {
  const stale = await listStaleBoards();
  for (const board of stale) {
    await deleteBoard(board.board_id);
    ctx.publish('boards', 'deleted', { board_id: board.board_id });
  }
  // returning undefined skips the automatic 'set' publish
});
```

If the function returns a value, it is published as a `set` event. If it returns `undefined`, no automatic publish happens - this lets you use `ctx.publish` exclusively without an unwanted `set` event overwriting your crud updates.

Cron expressions use 5 fields (`minute hour day month weekday`) or 6 with a leading `second`. Supported syntax: `*`, values, ranges (`9-17`), lists (`0,15,30`), and steps (`*/5`). Automatic ticks align to wall-clock minute/second boundaries and evaluate each absolute slot at most once per registration.

After a pause, only the current minute and second are evaluated; missed slots are not replayed. A backward clock adjustment does not repeat already evaluated slots. Jobs already running are skipped, and cluster leadership still requires the configuration below.

## Wiring the platform

Cron registers jobs when the module loads. The `init` hook from [`realtime()`](manual-setup.md#step-3-create-the-websocket-hooks-file) supplies the platform at startup so the first tick can publish before anyone connects.

Only wire `setCronPlatform` yourself if your app does not use `realtime()`.

```js
// src/hooks.ws.js
export { unsubscribe } from 'svelte-realtime/server';
import { setCronPlatform, pushHooks, message } from 'svelte-realtime/server';

// Keep the application's authenticated upgrade hook alongside these exports.
export { message };
export const open = pushHooks.open;
export const close = pushHooks.close;

export function init({ platform }) {
  setCronPlatform(platform);
}
```

If no platform is available when a tick fires, the tick does nothing and logs a warning once.

## Cluster mode

Each worker process runs its own cron tick. In a single-process deployment that's exactly what you want.

In a clustered deployment - whether `CLUSTER_MODE=reuseport` on Linux (N kernel workers per replica), acceptor mode on Windows / macOS (N internal workers per process), or N Docker replicas, or any combination - every worker fires every job in parallel by default.

For "send the daily summary at 9am" jobs, that's almost certainly wrong.

Wire a cluster-wide leader gate via `configureCron({ leader, bus })` (or via the higher-level `realtime({ bus, leader })` factory described in [Redis multi-instance](redis.md) - same outcome, one fewer wiring step). The canonical leader implementation lives in `svelte-adapter-uws-extensions/redis/leader` (Redis SETNX lease) and the canonical bus is `svelte-adapter-uws-extensions/redis/pubsub`:

```js
// src/hooks.ws.js (clustered, with extensions)
import { setCronPlatform, configureCron } from 'svelte-realtime/server';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';

import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
const redis = createRedisClient();

const leader = createLeader(redis); // instanceId defaults to a random hex; override for diagnostics
const bus = createPubSubBus(redis);

export async function init({ platform }) {
  await bus.activate(platform);
  setCronPlatform(platform);
  configureCron({ leader: leader.isLeader, bus });
}

export async function shutdown() {
  // Best-effort lease release so a sibling can take over within renewMs
  // (default 10s) instead of waiting for the full lease to expire.
  await leader.stop();
  await bus.deactivate();
}
```

Behavior with a leader configured:
- Only the worker whose `leader()` returns `true` proceeds with the tick. All other workers exit early and increment a `cron{status:'not-leader'}` metric.
- A throwing `leader()` is fail-closed: this worker skips the tick and logs in dev. Better to miss a tick than to double-fire because the leader-election machinery is broken.
- Single-flight, single-fire semantics still apply per cron path within the elected worker.

### Why also pass `bus`?

With only `leader` configured, the elected worker's cron publishes still go to uWS subscribers on that worker's process only. Subscribers connected to non-leader instances see nothing - because no other worker independently produced the publish. Wiring `bus` routes every cron fire through `bus.wrap(platform)` so the leader's publishes relay over the bus's pubsub channel and reach every cluster instance. This applies to both the `return value` auto-publish and the cron handler's own `ctx.publish(...)`.

`bus` is the extensions-package pubsub bus (`redis/pubsub` for the broadcast channel, `redis/sharded-pubsub` for per-shard channels at scale). Realtime uses `bus.wrap(platform)` for ordinary publications. A bus must expose `relayCoalesced` on its wrapped platform to carry coalesced values across processes. Without that hook, native coalesced relay covers sibling workers of the same adapter cluster.

The native worker adapter queues single publishes with coalesced writes in call order. A later `publishBatched` can arrive first because batched relay uses a separate path. A coalesced value sent through native fallback after a bus refuses it can likewise arrive before older values still queued on that bus.

Coalescing chooses the latest arrival for a key within each subscriber's pending queue. If application state requires an ordering guarantee across relay paths, carry a revision in each update and reconcile from the authoritative snapshot.

Setting `leader` without `bus` emits a single dev warning at `configureCron` time, since cluster intent without cluster fan-out is almost always a misconfig. Production deployments don't see the warning (it's `_IS_DEV`-gated like the rest of the cron diagnostics), so suppress is via fixing the wiring rather than via a config flag.

Without a leader configured (the default), every worker fires every job. svelte-realtime stays cluster-agnostic by design; the cluster transport (Redis or otherwise) is the extensions package's domain.
