# Cron scheduling

Use `live.cron()` to run server-side functions on a schedule and publish results to a topic. It has to be exported by name in [a form that the build finds](vite.md#which-exports-count).

```js
import { live } from 'svelte-realtime/server';

export const refreshStats = live.cron('*/5 * * * *', 'stats', async () => {
  return { users: await db.users.count(), orders: await db.orders.todayCount() };
});
```

The cron function publishes its return value as a `set` event on the given topic. A [page](pagination.md) `{ data, hasMore, cursor }` goes out as `refreshed`, so clients get its rows like on the first load. Other members of the page are not sent. Pair it with a `merge: 'set'` stream:
<!-- doc-code: ambient names="live" -->
```js
export const stats = live.stream('stats', async (ctx) => {
  return db.stats();
}, { merge: 'set' });
```

Cron jobs run outside a connection. Their `ctx` has no active `user` or `ws` but offers the RPC helpers `publish`, `signal`, `publishThrottled` and `publishDebounced`. The old `throttle` and `debounce` names are deprecated aliases.

Use `ctx.publish` to send individual `created` or `deleted` events to a CRUD stream.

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

Return `undefined` when you publish every update yourself. Otherwise the automatic `set` event can overwrite your CRUD updates.

Cron expressions take five fields (`minute hour day month weekday`) or six with a leading `second`. Each field accepts `*`, values, ranges (`9-17`), lists (`0,15,30`) and steps (`*/5`).

Automatic ticks align with wall-clock minute or second boundaries. Each registration evaluates an absolute time slot at most once.

After a pause, cron checks only the current minute and second. It skips missed slots and jobs already running. A clock adjustment backwards cannot repeat an evaluated slot. Clusters need the leader configuration below.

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
  return setCronPlatform(platform);
}
```

Return or await the result. The modules with a [stream policy](redaction.md#when-modules-with-a-policy-load) load once your `init` has ended, and what it publishes waits for them.

If a tick fires before a platform is available, cron skips it. In development it also warns once.

## Cluster mode

By default, every worker runs every job. That includes Linux workers using `CLUSTER_MODE=reuseport`, internal workers in acceptor mode on Windows or macOS, Docker replicas and combinations of these setups.

For a job such as sending a daily summary at 9 am, elect one worker with `configureCron({ leader, bus })`. If you already use `realtime()`, pass `realtime({ bus, leader })` as described in [Redis multi-instance](redis.md).

The example uses a Redis SETNX lease from `svelte-adapter-uws-extensions/redis/leader` and a bus from `svelte-adapter-uws-extensions/redis/pubsub`.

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
  await setCronPlatform(platform);
  configureCron({ leader: leader.isLeader, bus });
}

export async function shutdown() {
  // Release the lease, so that another server leads within renewMs
  // (10 seconds by default) and does not wait until the lease runs out.
  await leader.stop();
  await bus.deactivate();
}
```

Only a worker whose `leader()` returns `true` runs the tick. `leader` must answer at once: an async function is refused when it is configured, and a promise counts as a failed check, reported as `cron.leader.failed`. A job on the elected worker still runs at most once per slot and skips a tick if its previous run is active.

- Other workers skip the tick and increment `cron{status:'not-leader'}` when metrics are enabled.
- If `leader()` throws, that worker skips the tick to avoid duplicate work and reports `cron.leader.failed`.

### When the leader changes

No server runs jobs while none holds the lease. With the defaults of `createLeader` that is:

| The leading server | No leader for |
| --- | --- |
| stops cleanly | usually 1.5 to 4 seconds, at most 10 (`renewMs`) |
| crashes, or loses Redis before it stops | 20 to 40 seconds (what is left of `leaseMs`, plus `renewMs`) |

A clean stop releases the lease. [Redis multi-instance](redis.md#when-a-server-stops) says when that happens and what older versions of the extensions need.

- **A job with five fields runs once per minute across the change.** The next leader leaves out what the old one has started. It makes up for a job that came due after the old leader stopped, if it leads before the minute is over.
- **After a crash, a job that came due without a leader is left out.** Only a server that starts in that minute and leads at once still runs it. A job whose minute ended without a leader is left out in any case. `0 9 * * *` then runs the next day.
- **A job with seconds is left out in the gap.** Write a rare job with five fields, `0 9 * * *` and not `0 0 9 * * *`.
- **A job that was cut off is not repeated.** It counts as run once it has started. Use a [durable task](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/docs/extensions/tasks.md) for work that has to finish.

This takes a version of the extensions after `0.6.0-next.66` on the old and on the new server, and `leader.isLeader` itself as the option. With an older version, a wrapper such as `() => leader.isLeader()` or a leader of your own, nothing is made up for, and a server that starts and leads at once runs the jobs of the current minute again. Make such jobs safe to repeat. The same holds when Redis does not answer within half a second as the job starts.

### Why also pass `bus`?

With `leader` alone, subscribers on other instances miss the elected worker's updates. No other worker runs the job to publish a local copy.

Configure `bus` to relay updates to every instance. Both the automatic `set` event for a return value and calls to `ctx.publish(...)` use the shared publish path through `bus.wrap(platform)`.

The extensions package provides `redis/pubsub` for one broadcast channel and `redis/sharded-pubsub` for [a channel per topic](redis.md#sharded-bus).

For coalesced values to cross processes, the wrapped platform must expose `relayCoalesced`. Without that hook, native relay reaches only sibling workers in the same adapter cluster.

The native worker adapter queues single publishes and coalesced writes in call order. Two cases can change the order subscribers see.

- A later `publishBatched` can arrive first because batched relay uses a separate path.
- If a bus refuses a coalesced value, native fallback can deliver it ahead of older values still queued on that bus.

Coalescing chooses the latest arrival for a key within each subscriber's pending queue. If application state requires an ordering guarantee across relay paths, carry a revision in each update and reconcile from the authoritative snapshot.

In development, `configureCron` warns once when you set `leader` without `bus`. Connect the bus to resolve the warning. There is no flag to silence it. The `_IS_DEV` check excludes this warning from production.

Without a leader, every worker runs every job. Cluster transports such as Redis come from the extensions package.
