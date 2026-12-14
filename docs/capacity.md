# Capacity model

Every internal Map / Set / array with caller-driven growth is bounded by default. Numbers are deliberately generous - far above any healthy single-instance workload - so they catch obvious bugs (subscribe-leak, register-without-deregister) without biting real apps.

Each cap is one of three saturation behaviors:

- **REJECT** - caller gets an explicit error or a documented silent skip.
- **WARN-ONLY** - logs once per category; structure keeps growing because eviction would corrupt routing.
- **FIFO-evict** - drops oldest insertion-order entries; safe for dedup state where re-warn or duplicate is acceptable.

| Cap                                  | Default     | Behavior     | Notes                                                               |
| ------------------------------------ | ----------- | ------------ | ------------------------------------------------------------------- |
| `MAX_PUSH_REGISTRY`                  | 10,000,000  | WARN+skip    | Per-userId connection registry for `live.push({ userId })`.         |
| `TOPIC_WS_COUNTS_WARN_THRESHOLD`     | 1,000,000   | WARN-only    | Per-topic subscriber index. Eviction would corrupt routing.         |
| `SILENT_TOPIC_WARN_DEDUP_MAX`        | 1,000,000   | FIFO-evict   | Dev-mode silent-topic warning dedup set.                            |
| `PUBLISH_RATE_WARN_DEDUP_MAX`        | 1,000,000   | FIFO-evict   | Dev-mode publish-rate warning dedup set.                            |
| `MAX_PRESENCE_REF`                   | 1,000,000   | WARN+skip    | Room members this worker tracks.                                    |
| `MAX_OPTIMISTIC_QUEUE_DEPTH`         | 1,000       | REJECT       | Per-stream in-flight `mutate()` queue depth.                        |
| Rate-limit identities                | 5,000 + 1,000 per pool | REJECT | Separate guest and signed-in pools with a small-tenant reserve. |
| Throttle/debounce timers             | 5,000       | direct       | At cap, publishes immediately instead of dropping.                  |
| Exact topic names per registry       | 10,000      | REJECT       | Replay and redaction each allow 1,000 per tenant and 100 per principal by default. Configure `topicMetadata` for each worker. |
| Idempotency results                  | 10,000      | REJECT       | In-process `live.idempotent()` store; never evicts live results.    |
| Per-stream history                   | 50          | FIFO         | `store.history` undo/redo ring; configurable via `enableHistory`.   |
| Per-stream devtools events           | 20          | FIFO         | Recent-events ring shown in `__devtools`.                           |

The first six are exported as named constants from `svelte-realtime/server` and `svelte-realtime/client` so apps writing tools or dashboards can read them programmatically. The remaining caps are internal; their values are documented here for capacity planning.

## MAX_PUSH_REGISTRY (10,000,000)

Per-process Map of userId -> { ws, platform } populated by `pushHooks.open` and drained by `pushHooks.close`. When the registry reaches the cap, new userIds are not registered (the connection still works, it just can't be the target of `live.push({ userId })` until existing entries clear). A one-shot warning surfaces the saturation. Hitting this typically means push registrations are not being released on disconnect - check `hooks.ws.js` wires `pushHooks.close`.

## TOPIC_WS_COUNTS_WARN_THRESHOLD (1,000,000)

Per-process Map<topic, Set<ws>> tracking which sockets hold an active stream subscription per topic. Used by the realtime layer to pass `remainingSubscribers` to `__onUnsubscribe`. Eviction would corrupt subscribe / unsubscribe routing, so this is WARN-ONLY: the map keeps growing past the threshold, but a one-shot warning surfaces. Hitting this typically means runaway dynamic-topic generation (per-request topic strings); prefer aggregating into stable topic names.

## SILENT_TOPIC_WARN_DEDUP_MAX (1,000,000)

Dev-mode set of topics that have already fired the silent-topic warning. FIFO-evicts at the cap (dropping the oldest topic just lets it re-warn on its next over-threshold subscribe). Dev-only; production code paths are constant-folded out.

## PUBLISH_RATE_WARN_DEDUP_MAX (1,000,000)

Dev-mode set of topics that have already fired the high-frequency publish-rate warning. FIFO-evicts at the cap (dropping the oldest topic just lets it re-warn on its next sample tick). Dev-only.

## MAX_OPTIMISTIC_QUEUE_DEPTH (1,000)

Per-stream upper bound on concurrent in-flight `store.mutate(asyncOp, change)` calls. When the queue depth equals the cap, the next `mutate()` rejects with `MAX_OPTIMISTIC_QUEUE_DEPTH=1000`.

Hitting this means either the server is unresponsive (mutates are not settling), the call site is firing mutates faster than the server can confirm, or a bulk operation is being submitted as N individual mutates instead of one batch. For bulk actions over 1000 items, prefer `batch()` or a single bulk-RPC handler. The cap protects the worst-case display-recompute cost during slow-server scenarios; recompute walks the full queue on every server event so cost grows linearly.

## Rate-limit identities (5,000 per pool plus reserve)

Declared limits and `live.rateLimit()` share a worker-local table of sliding windows. Guests and signed-in callers each have 5,000 slots. Each pool also has 1,000 reserve slots shared by tenants with fewer than 50 windows in that pool (unscoped callers count as one tenant). At capacity, new keys get `RATE_LIMITED`. Pressure can trigger one stale-window sweep per second. Existing windows remain available.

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

- At its identity limit a caller can replace its own oldest cached envelope result. Retrying that old key can run the handler again. A `keyFrom` result can represent shared work and is never replaced.
- At any other limit, or with nothing replaceable, a new key gets `IDEMPOTENCY_CAPACITY` before execution. No result is evicted. Other callers cannot evict your results.
- Refusal at the caller's share includes `retryAfter` in milliseconds until the earliest possible expiry, counting running work as committed now. The hint can be as long as the TTL. It is omitted while a running key of the caller can become replaceable when finished.

### Release slots

Cached results survive disconnect so reconnecting clients can replay their keys. Expiry, abort and erasure free slots. Expired results are pruned every 30 seconds and on admission pressure. A zero TTL retains only running work.

If new keys cannot wait for expiry, shorten `ttl`, partition by tenant, require sign-in for keyed calls or choose a durable store.

With `live.metrics(...)`, `svelte_realtime_idempotency_capacity_total{outcome}` counts `replaced` and `rejected` admissions without identifying callers.
