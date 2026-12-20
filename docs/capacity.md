# Capacity model

Internal maps, sets and arrays that grow with caller activity have limits or warning thresholds by default. These leave room for large workloads on one instance while helping you find leaked subscriptions and registrations.

- **REJECT** returns an error. **WARN+skip** warns and skips the new registration.
- **WARN-only** logs once per category and allows growth where eviction would break routing.
- **FIFO** and **FIFO-evict** remove the oldest entries first. An evicted warning can appear again.
- **direct** publishes immediately when no timer slot is free.

| Cap                                  | Default     | Behavior     | Notes                                                               |
| ------------------------------------ | ----------- | ------------ | ------------------------------------------------------------------- |
| `MAX_PUSH_REGISTRY`                  | 10,000,000  | REJECT       | Tracked connection registry for `live.push`, `live.notify`, and `live.revoke`. |
| `TOPIC_WS_COUNTS_WARN_THRESHOLD`     | 1,000,000   | WARN-only    | Per-topic subscriber index. Eviction would corrupt routing.         |
| `SILENT_TOPIC_WARN_DEDUP_MAX`        | 1,000,000   | FIFO-evict   | Dev-mode silent-topic warning dedup set.                            |
| `PUBLISH_RATE_WARN_DEDUP_MAX`        | 1,000,000   | FIFO-evict   | Dev-mode publish-rate warning dedup set.                            |
| `MAX_PRESENCE_REF`                   | 1,000,000   | WARN+skip    | Room members this worker tracks.                                    |
| `MAX_OPTIMISTIC_QUEUE_DEPTH`         | 1,000       | REJECT       | Per-stream in-flight `mutate()` queue depth.                        |
| Rate-limit identities                | 5,000 + 1,000 per pool | REJECT | Separate guest and signed-in pools with a small-tenant reserve. |
| Throttle/debounce timers             | 5,000       | direct       | At cap, publishes immediately instead of dropping.                  |
| Exact topic names per registry       | 10,000      | REJECT       | Replay and redaction each allow 1,000 per tenant and 100 per principal by default. Configure `topicMetadata` for each worker. |
| Idempotency results                  | 12,000      | REJECT       | `live.idempotent()` has 10,000 call slots and 1,000 each for cron and alarms. See the replacement rules below. |
| Per-stream history                   | 50          | FIFO         | `store.history` undo/redo ring; configurable via `enableHistory`.   |
| Per-stream devtools events           | 20          | FIFO         | Recent-events ring shown in `__devtools`.                           |

For tools and dashboards, import the first five constants from `svelte-realtime/server` and `MAX_OPTIMISTIC_QUEUE_DEPTH` from `svelte-realtime/client`. Use the remaining internal limits for capacity planning.

## MAX_PUSH_REGISTRY (10,000,000)

`pushHooks.open` tracks each identified connection in one per-process registry shared by `live.push`, `live.notify` and `live.revoke`. `pushHooks.close` removes it.

A full registry warns once and closes new connections that require tracking with code `1013` (`revocation_registry_full`) until existing connections close. Check that `hooks.ws.js` calls `pushHooks.close` on disconnect.

## TOPIC_WS_COUNTS_WARN_THRESHOLD (1,000,000)

Each process keeps a `Map<topic, Set<ws>>` of sockets subscribed to each topic. Realtime uses it to pass `remainingSubscribers` to `__onUnsubscribe`.

Evicting entries would break subscription routing, so the map keeps growing after a single warning. If you see it, check for code that creates a topic per request. Group events under stable topic names where possible.

## SILENT_TOPIC_WARN_DEDUP_MAX (1,000,000)

Dev-mode set of topics that have already fired the silent-topic warning. FIFO-evicts at the cap (dropping the oldest topic just lets it re-warn on its next over-threshold subscribe). Dev-only; production code paths are constant-folded out.

## PUBLISH_RATE_WARN_DEDUP_MAX (1,000,000)

Dev-mode set of topics that have already fired the high-frequency publish-rate warning. FIFO-evicts at the cap (dropping the oldest topic just lets it re-warn on its next sample tick). Dev-only.

## MAX_OPTIMISTIC_QUEUE_DEPTH (1,000)

Per-stream upper bound on concurrent in-flight `store.mutate(asyncOp, change)` calls. When the queue depth equals the cap, the next `mutate()` rejects with `MAX_OPTIMISTIC_QUEUE_DEPTH=1000`.

Each server event recomputes the display by walking the whole queue. The cost grows linearly with the number of pending mutations.

If you reach the cap, check whether the server has stopped responding or the client is sending mutations faster than the server can confirm them. For bulk actions over 1,000 items, group calls with `batch()` or use one bulk RPC handler.

## Rate-limit identities (5,000 per pool plus reserve)

Declared limits and `live.rateLimit()` share a table of sliding windows on each worker. Guests and signed-in callers have separate pools of 5,000 slots each. `maxBuckets` in `live.rateLimits()` changes that number.

Each pool reserves an additional 1,000 slots (a fifth of `maxBuckets` below 5,000) for tenants with fewer than 50 windows in that pool. All unscoped callers count as one tenant.

Under pressure, a worker can sweep stale windows once per second. When no eligible slots remain, new keys get `RATE_LIMITED`, or replace a little-used window with [`overflow: 'evict'`](rate-limiting.md#how-many-callers-fit). Existing windows stay available under the default `'reject'`.

Closing a socket releases its default guest windows. Account windows and custom keys survive disconnects. A shared custom key counts once, against the pool of the first caller.

## Throttle/debounce timers (5,000)

Active per-key throttle and debounce entries (`ctx.publishThrottled()` / `ctx.publishDebounced()`). At capacity, new entries bypass the timer and publish immediately so data is never silently dropped.

## MAX_PRESENCE_REF (1,000,000)

Each worker keeps one entry per user and room. `live.room` adds it when the user subscribes to the room's data and removes it after they leave, with five seconds of reconnect grace. The entry has two jobs:

1. It counts the user's connections, so two tabs count as one member and a brief reconnect does not publish a leave and a join.
2. It holds the value your `presence(ctx)` function returned, so a new subscriber gets the full roster on a single instance.

At the cap, entries already waiting to leave go first. If the map is still full, the new join is dropped and a warning appears once. That user stays invisible in the roster until entries clear.

For several instances, [set `platform.redis`](redis.md#share-room-lists-between-instances) to share one roster. The cap still applies to the members each worker tracks.

## Idempotency results (12,000)

The in-process `live.idempotent()` store has three independent pools. Running keys and cached results both count against the caller that created them. These limits apply per process.

| Pool | Slots | Who can use them |
| --- | --- | --- |
| RPCs and other calls | 10,000 | Callers, subject to the shares below |
| Cron jobs | 1,000 | Declared jobs only |
| Room alarms | 1,000 | Alarms only |

### Share the call pool

With a tenant resolver, each trusted `ctx.tenantId` gets up to 1,000 slots. Unscoped calls share one tenant bucket. Without a resolver callers share the whole pool.

| Scope | Maximum | Reserved capacity |
| --- | --- | --- |
| Tenant | 1,000 | Last 1,000 global slots only for tenants below 100. |
| Identity in a tenant | 100 | Last 100 tenant slots only for identities below 10. |
| Identity without a resolver | 1,000 | Last 1,000 slots only for identities below 100. |

Signed-in identities count across connections. Guests count per connection and cannot use either reserve. Even in a guest-only app a new guest key needing space at 9,000 overall or 900 in its tenant gets `IDEMPOTENCY_CAPACITY`. Eligible signed-in callers can fill the rest.

A server call without a user, such as a `.load()` or form action, shares one identity bucket per tenant. It cannot replace results because visitors are indistinguishable. A visitor varying `keyFrom` input can exhaust this share for all signed-out callers. Pass a user to `.load()`, keep visitor input out of the key or shorten `ttl`.

### Budget scheduled work

A per-tick cron key at one per minute fills its pool in about 17 hours at the default 48-hour TTL. Set its `ttl` near the period. A full pool raises `IDEMPOTENCY_CAPACITY` and reports a failed tick.

With a resolver, each tenant's alarms get up to 100 slots. The last 100 slots only admit tenants below 10. Unscoped rooms share one tenant's 100. Without a resolver alarms share the full pool.

A refused alarm emits `alarm.execution.failed` and skips the effect. In-memory alarms do not retry. A durable store keeps the failed execution for an explicit retry.

### Handle replacement and refusal

At the identity limit, a caller can replace its own oldest cached envelope result. Retrying that old key can run the handler again. Other callers cannot evict your results. A `keyFrom` result may represent shared work and is never replaced.

At any other limit, or if nothing is replaceable, new keys get `IDEMPOTENCY_CAPACITY` before execution. The store keeps all existing results.

At the caller's own limit, `retryAfter` gives the milliseconds until the earliest possible expiry. It counts running work as committed now and can be as long as the TTL. It is omitted if a running key could become replaceable when it finishes.

### Release slots

Cached results survive disconnect so reconnecting clients can replay their keys. Expiry, abort and erasure free slots. Expired results are pruned every 30 seconds and on admission pressure. A zero TTL retains only running work.

If new keys cannot wait for expiry, shorten `ttl`, partition by tenant, require sign-in for keyed calls or choose a durable store.

With `live.metrics(...)`, `svelte_realtime_idempotency_capacity_total{outcome}` counts `replaced` and `rejected` admissions without identifying callers.
