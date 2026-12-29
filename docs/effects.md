# Effects

Use `live.effect` to run a server-side handler whenever a source topic
publishes. The publisher doesn't wait for the handler. An effect has no
output topic for clients to subscribe to. It has to be exported by name in [a form that the build finds](vite.md#which-exports-count). [Source gap notices](delta-sync.md#external-change-source-gaps)
never trigger effects.

```js
// src/live/notifications.js
import { live } from 'svelte-realtime/server';

export const orderNotifications = live.effect(['orders'], async (event, data, platform) => {
  if (event === 'created') {
    await email.send(data.userEmail, 'Order confirmed', templates.orderConfirm(data));
  }
});
```

Export `init` from `realtime()` in your WebSocket hooks, so that effects also see
events published before the first browser connects. The first such event loads
the live modules. On a cluster this can be an event from another server while
your own `init` still runs, so don't use a database that `init` connects at the
top level of a live module. A [dynamic import inside a page's load function](redaction.md#when-modules-with-a-policy-load)
waits for setup in `src/hooks.ws`, but a static import can run before it ends.
Up to 10,000 events and about 64 MB of data wait meanwhile,
and each effect, outbound webhook, aggregate and static derived stream receives
those on its topics as soon as its own module has loaded. An aggregate with a [start value](aggregates.md#per-window-snapshots)
skips them, because its loader reads what was written before. A module that has
not loaded after 60 seconds is reported, and events no longer wait for it.

When an effect watches both `orders` and an aggregate of `orders`, it receives
the order event and the aggregate update in publish order. Synchronous reducers
finish before the effect starts. Set `debounce` to keep only the latest event
after a quiet period. Use a finite delay from 0 to 2147483647 ms. The default
is 0, which disables debouncing.

## Chained publishes

One publish can trigger up to nine rounds of effects, derived streams and
aggregates in a process. A publish from the ninth round still reaches
subscribers, but its watchers stop. The server reports
[`reactive.chain.stopped`](errors.md#realtime-err-reactive-chain-stopped)
once per affected topic for up to 1000 distinct topics.

An `await` inside a handler and a configured debounce carry the count forward.
A timer you create in the handler starts a new chain if it fires after the
handler settles. This also applies to work you start without awaiting it or
returning its promise. Each process counts separately. Avoid cycles that cross
workers or start fresh timers. For a long queue, use a worker that drains the
queue directly.

Carrying the count across an `await` takes about 150 ns per call on Node 24. A
function that returns no promise, such as one that only counts in memory, does
not pay it, unless it returned one before.

## Multi-node deployments

By default, every worker on the cluster bus runs the effect once per
publish. With N replicas, one order can trigger N confirmation emails.
To send emails or call external webhooks from one replica, set
`leaderOnly: true` and pass the elected leader next to the bus:
`realtime({ bus, leader: leader.isLeader })`. The leader check comes from
`svelte-adapter-uws-extensions/redis/leader` or your own election.
[Redis](redis.md) shows the complete setup.

```js
import { live } from 'svelte-realtime/server';

export const orderNotifications = live.effect(['orders'], async (event, data) => {
  if (event === 'created') {
    await email.send(data.userEmail, 'Order confirmed', templates.orderConfirm(data));
  }
}, { leaderOnly: true });
```

Each worker asks `leader()` when an event arrives, or with a `debounce` when
the quiet period ends. A call that was accepted runs to its end, also when
another worker becomes leader meanwhile. Without a configured leader, the
effect runs normally, as in local development.

While `leader()` throws, that worker skips the effect and reports
[`reactive.leader.failed`](errors.md#diagnostic-reactive.leader.failed).

This is not a delivery guarantee. While no worker is leader, all of them skip
the event. While two believe to be leader, or when a stopping leader finishes
a debounced effect early, it can run twice. Keep receivers idempotent. For work
that must not be lost, such as a payment, write a task to a durable queue in the
handler that publishes the event.

The leader only sees what reaches it:

| Setup | Events from other workers |
|---|---|
| Redis pub/sub bus | All |
| [Sharded Redis bus](redis.md) | All, because every worker follows the sources of its watchers. An outbound webhook alone [does not count](outbound-webhooks.md) |
| `CLUSTER_WORKERS` without a bus | None. The relay between workers reaches browsers only. The server reports [`reactive.leader.no-bus`](errors.md#diagnostic-reactive.leader.no-bus) |

[`live.derived()`](derived-streams.md#options) with a fixed source list and
[`live.aggregate()`](aggregates.md#cluster-mode) take `leaderOnly` too.

## When the server stops

A [graceful stop](graceful-shutdown.md#work-that-handlers-leave-behind) waits up to `drainMs` for calls that are running or waiting, and for calls that they cause. A crash loses them. For work that must not be lost, such as a payment, write a durable task in the handler that saves the order.

## Queue limits

Each effect has `maxConcurrent` running slots (default 32). When they're
busy, up to `maxQueued` calls (default 10000) wait in publish order.
`overflow` decides what to do when the queue fills.

- `'reject'` (default) skips the incoming call. Each skip increments
  `svelte_realtime_background_total{kind="effect",result="rejected"}`.
- `'coalesce'` replaces the newest waiting call with the incoming one.
  Use it when only the latest event matters, as in a cache refresh or recount.

The first rejection sends a `LiveError` with code `OVERLOADED` to
`onError('effect', err)` and emits `reactive.effect.overflow`. Rejections
count toward the same overflow episode until the queue drains to half of
`maxQueued`.

## Effect deadlines

A call that stays pending past `timeoutMs` (default 30000 ms) releases its
slot when the deadline check runs. Realtime reports `TIMEOUT` through
`onError('effect', err)`. The handler keeps running. Realtime ignores a late
result but still reports a late rejection through `onError`.

To prevent overlap, set both `maxConcurrent: 1` and `timeoutMs: Infinity`.
With a finite deadline, the next call can start while the previous handler
is still running.

At most twice `maxConcurrent` calls can be running, including those that
released their slots. At that limit, further calls wait until a handler
settles. Watch `svelte_realtime_background_queued` and
`svelte_realtime_background_oldest_age_seconds` for `kind="effect"`.
With the default overflow policy, calls beyond `maxQueued` get `OVERLOADED`.

For example, `live.effect(['orders'], sendReceipt, { maxConcurrent: 4, maxQueued: 500 })`
allows four running slots and 500 waiting calls. Use `Infinity` to remove a
limit or the deadline.

All tenants using the same effect share its queue and running slots. There
is no per-tenant reservation. Each outbound webhook has its own queue and
concurrency limit, independent of effects.
