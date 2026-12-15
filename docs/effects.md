# Effects

Server-side reactive side effects that fire when source topics publish. Fire-and-forget - no topic, no client subscription.

```js
// src/live/notifications.js
import { live } from 'svelte-realtime/server';

export const orderNotifications = live.effect(['orders'], async (event, data, platform) => {
  if (event === 'created') {
    await email.send(data.userEmail, 'Order confirmed', templates.orderConfirm(data));
  }
});
```

Effects are server-only. They fire whenever a matching topic publishes and cannot be subscribed to from the client.

## Multi-node deployments

With a cluster bus enabled, relayed publishes reach every worker, so an effect runs once per node by default (N times across N replicas). For external side effects such as sending emails or charging webhooks, pass `{ leaderOnly: true }` and configure a cluster leader with `configureCron({ leader })` (from `svelte-adapter-uws-extensions` or your own election hook):

```js
import { live } from 'svelte-realtime/server';

export const orderNotifications = live.effect(['orders'], async (event, data) => {
  if (event === 'created') {
    await email.send(data.userEmail, 'Order confirmed', templates.orderConfirm(data));
  }
}, { leaderOnly: true });
```

With `leaderOnly: true`, non-leader replicas skip dispatching the effect (and a throwing `leader()` callback fails closed). When no leader is configured (single-node or local development), the effect runs normally. Downstream receivers should still be idempotent because leader transitions are at-least-once.

`live.derived()` and `live.aggregate()` also accept `{ leaderOnly: true }`: only the elected leader publishes derived or aggregate outputs onto the cluster bus (eliminating N x N broadcast amplification and preventing a freshly restarted follower from overwriting cluster state with cold counts while followers still fold aggregate events locally for warm failover).

Each effect runs at most `maxConcurrent` calls at once (default 32) and queues at most `maxQueued` more (default 10000) in publish order, so a stalled handler cannot pile up unbounded work. A publish that finds both full is the effect's overflow, set by `overflow`:

- `'reject'` (default): that call is skipped. The first skip of an overflow episode reaches `onError('effect', err)` as a `LiveError` with code `OVERLOADED` and emits a `reactive.effect.overflow` event, and the episode ends once the queue is back to half of `maxQueued`; every skip counts in `svelte_realtime_background_total{kind="effect",result="rejected"}`.
- `'coalesce'`: the new call replaces the newest waiting one, for effects where only the latest event matters (a cache refresh, a recount).

## Effect deadlines

A call still pending `timeoutMs` after it started (default 30000) gives its slot back, so a handler that never settles cannot stall the effect for good; the handler keeps running, its late result is ignored (a late rejection is still reported through `onError`), and the release reaches `onError('effect', err)` with code `TIMEOUT`. A released call no longer holds a slot, so the next call runs alongside it: past its deadline `maxConcurrent: 1` is no longer a mutex.

Pass `timeoutMs: Infinity` to an effect whose calls must never overlap. Released calls count against a total of twice `maxConcurrent` calls alive: the effect starts a new call only while fewer than that are running, so an effect whose calls never settle stops starting calls until one settles. That shows as rising `svelte_realtime_background_queued` and `svelte_realtime_background_oldest_age_seconds` for `kind="effect"`, and as `OVERLOADED` rejections once `maxQueued` calls wait.

Pass `Infinity` to lift a limit or the deadline, for example `live.effect(['orders'], sendReceipt, { maxConcurrent: 4, maxQueued: 500 })`.

All tenants using the same effect share its queue and running slots. There
is no per-tenant reservation. Each outbound webhook has its own queue and
concurrency limit, independent of effects.
