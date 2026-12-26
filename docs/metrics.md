# Prometheus metrics

Opt-in instrumentation for RPC calls, stream subscriptions, and background work. Zero overhead if not called.

`live.metrics(registry)` is a one-time setup call. The top of `src/hooks.ws.{js,ts}` is a natural place, since it loads once when the server boots. Pass the `createMetrics()` registry from `svelte-adapter-uws-extensions/prometheus` directly (including with `{ lifeline: true }`):

```js
// src/hooks.ws.js
import { live, realtime } from 'svelte-realtime/server';
import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';

const metrics = createMetrics();
live.metrics(metrics);

export const { open, close, message, unsubscribe, init, shutdown } = realtime();
```

Register the metrics endpoint where you configure routes on your uWS app.

```js
app.get('/metrics', metrics.handler);
```

Realtime adapts the extensions registry's positional create methods automatically and forwards its own explicit duration histogram `buckets` (seconds-valued bounds from 1 ms to 10 s, preserving that range independently of the registry's generic 1 s default). Once a metric is registered, every increment, observation, and gauge update flows directly to the extensions registry, so the emitted Prometheus output is exactly what `metrics.serialize()` produces.

See the [registered series](#registered-metrics) for per-function `svelte_realtime_rpc_inflight` and `svelte_realtime_rpc_queued` admission gauges, cohorts, `live.perfBudget` and `lifeline`. Cron, alarms, polls, derived streams, effects, outbound webhooks and dead-letter replays share the [background metrics](background-metrics.md) exported as `BACKGROUND_METRICS`.

## Polling

Polling burns CPU and database work re-reading unchanged data and adds up to a full interval of latency; a publish costs nothing until something actually changes. That principle is structural in this framework - loaders re-run on `invalidateOn` topic publishes, `live.derived` recomputes on source publishes, `ctx.setAlarm()` schedules per-room work - so reaching for a poll loop almost always means a push primitive fits better.

`live.poll(fn, intervalMs)` exists for the genuine leftovers (an external system with no change feed) and works exactly as named, but it nudges once per process (dev only) toward the push shapes before you build on it. It returns a stop function.

## Registry shape

`live.metrics()` accepts the extensions `createMetrics()` registry directly, or any custom object exposing:

- `counter({ name, help, labelNames }) -> { inc(labels?) }`
- `histogram({ name, help, labelNames, buckets }) -> { observe(labels, value) }`
- `gauge({ name, help, labelNames }) -> { inc(), dec(), set?(labels, value) }`

Every registered descriptor includes `labelNames` (as `[]` when unlabeled), so a `prom-client` registry adapter works without special-casing unlabeled metrics.

Forward `buckets` unchanged when adapting a registry. Each duration
histogram uses seconds, including fractional bounds for the buckets
from 1 ms through 10 s.

For Smooth tick health, the worker combines all authoritative rooms.
These series have no room, topic or tenant labels.

| What to check | Prometheus series |
| --- | --- |
| Late ticks | `svelte_realtime_smooth_ticks_late_total` |
| Discarded tick deadlines | `svelte_realtime_smooth_tick_dropped_debt_ticks_sum` |
| Backoff events | `svelte_realtime_smooth_tick_overrun_backoffs_total` |

If you prefer `prom-client`, wire it the same way: `counter: ({ name, help, labelNames }) => new client.Counter({ name, help, labelNames, registers: [register] })`, and likewise for `Histogram` (forwarding `buckets`) and `Gauge`.

## Registered metrics

- `svelte_realtime_rpc_total` - RPC call count by path and status
- `svelte_realtime_rpc_duration_seconds` - RPC latency by path, with explicit fractional-second buckets from 1 ms through 10 s
- `svelte_realtime_rpc_errors_total` - RPC errors by path and code, including calls refused before they run (`UNAVAILABLE` during a shutdown drain, `PROTOCOL_MISMATCH`, upload admission limits, `OVERLOADED` from [RPC admission](rpc-admission.md)), which also count in `svelte_realtime_rpc_total`
- `svelte_realtime_rpc_overloaded_total` - calls [RPC admission](rpc-admission.md) refused, by registered `path`, `reason` (`concurrency_limit`, `queue_full`) and `scope` (`connection`, `route`, `global`); the same calls count in `svelte_realtime_rpc_errors_total` with code `OVERLOADED`
- `svelte_realtime_rpc_inflight` - RPC calls of each registered `path` running in this worker, from admission until the handler settles
- `svelte_realtime_rpc_queued` - RPC calls of each registered `path` waiting in this worker's admission queue. Both admission gauges are sampled once a second and written with `set` only when a value changed, so the registry's gauge needs a `set(labels, value)` method (the extensions `createMetrics()` gauge has one)
- `svelte_realtime_upload_limits_total` - upload starts and chunks refused by a limit, by `limit`: `session`, `user`, `process`, `tenant`, `process_bytes` or `tenant_bytes` (no user or tenant ids)
- `svelte_realtime_idempotency_capacity_total` - in-process `live.idempotent` admissions at a capacity limit, by `outcome`: `replaced` (a caller at its own share gave up its oldest result) or `rejected` (`IDEMPOTENCY_CAPACITY`); no caller ids
- `svelte_realtime_rpc_delivery_total` - final text/binary RPC reply attempts by bounded `path` and `outcome`: `delivered` (accepted without pressure, not a client acknowledgement), `backpressure` (waits for the client, or dropped), `closed`, or `exception`. Batch replies count each call; an oversized batch rejection counts once under `__batch__`; early stream attaches, uploads, direct calls and fire-and-forget calls are excluded. Execution success remains independent of delivery.
- `svelte_realtime_lock_waiters` - gauge of queued in-process lock callers, with no labels
- `svelte_realtime_lock_events_total{status}` - counts lock events by `status` (`queued`, `acquired`, `queue_full`, `wait_timeout` or `execution_timeout`)
- `svelte_realtime_stream_subscriptions` - active stream subscription gauge
- `svelte_realtime_cron_total` - cron execution count by path and status
- `svelte_realtime_cron_errors_total` - cron errors by path
- `svelte_realtime_assertion_violations_total` - assertion violations by `category` and `severity` (`soft` or `fatal`) (see [Production assertions](production-assertions.md)). Use `sum by (category)` for one series per category.
- `svelte_realtime_webhook_admission_denied_total` - outbound webhook deliveries and dead-letter replays refused before their first attempt. This counter has no labels.
- `svelte_realtime_webhook_dead_letter_failures_total` - failed webhook deliveries the dead-letter store could not persist (see [Dead-letter queue](outbound-webhooks.md#dead-letter-queue))
- `svelte_realtime_smooth_ticks_late_total`, `svelte_realtime_smooth_tick_dropped_debt_ticks`, `svelte_realtime_smooth_tick_overrun_backoffs_total` - worker-total authoritative `live.smooth()` tick lateness, discarded catch-up ticks (histogram), and overrun backoffs. Intentionally unlabeled (no per-room or channel label) so high room churn cannot explode metric cardinality; read per-room values from `world.tickHealth()` inside `onTick`.
- `svelte_realtime_doc_peer_refusals_total{source}` - edits another worker accepted and this one refused by its own `maxDocumentBytes` or root-type limit, received as a relayed `update` or a `sync-reply`
- `svelte_realtime_doc_refusals_total{code}` - document edits refused or sent back for another sync, by error code (`VALIDATION`, `FORBIDDEN`, `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `ROOT_TYPES_LIMIT_EXCEEDED`, `UPDATE_TOO_COMPLEX`, `MALFORMED_UPDATE`, `OVERLOADED`, `UNAVAILABLE`, `INTERNAL_ERROR`)
- `svelte_realtime_background_*` - cron, alarm, poll, derived, effect, outbound webhook and dead-letter work, one bounded schema described in [Background work metrics](background-metrics.md)

## Cohort-stratified metrics - never trust the aggregate

An aggregate p99 that looks healthy can hide a cohort - old devices, cellular links, a far region - that is entirely broken, because the fast majority drowns it in the quantile. Pass a `cohort` classifier and every RPC execution series carries the caller's cohort label:

```js
import { live } from 'svelte-realtime/server';

live.metrics(registry, {
  // Classified ONCE per connection from whatever your upgrade hook stashed
  // on the connection's user data. Keep the cardinality SMALL.
  cohort: (userData) => `${userData.deviceClass}-${userData.netClass}` // 'desktop-fast', 'mobile-3g', ...
});
```

The classifier must be synchronous. Distinct labels are bounded at 16 (overflow folds into `'other'`; a pre-identification guard path or a throwing classifier reads `'unknown'`). The unlabeled aggregate stays derivable by summing - dashboard the per-cohort series first and the aggregate as context, not the other way around.

## Per-subsystem performance budgets

Declare how long a subsystem is ALLOWED to take, measure what it ACTUALLY takes, and let the dashboard render budget vs actual over time - the drift is the early warning, the exceeded counter is the alert:

```js
import { live } from 'svelte-realtime/server';

const tickBudget = live.perfBudget('tick', 8); // 8ms per game tick

// Per iteration - either wrap:
tickBudget.measure(() => runTick());
// ...or record a duration you already have:
tickBudget.track(elapsedMs);
```

Emits `svelte_realtime_perf_budget_seconds` (gauge - the declaration), `svelte_realtime_perf_actual_seconds` (histogram), and `svelte_realtime_perf_budget_exceeded_total` (counter), all labeled by `subsystem`. Requires `live.metrics()` first.

## Pause-aware lifeline `/metrics`

A `/metrics` handler that serializes the registry inline competes with whatever is melting the event loop - exactly when you need the numbers most, the scrape adds work or stalls. The lifeline decouples them: the registry is pre-serialized on a background interval into an in-memory snapshot, and the admin route serves THAT string in O(1):

```js
import { live } from 'svelte-realtime/server';

live.metrics(registry, { lifeline: true }); // or { lifeline: { intervalMs: 5000 } }
```

`GET <adminPath>/metrics` (behind the same fail-closed `realtime({ admin })` auth gate as `/dlq` and `/introspect`) answers with the snapshot; its age rides the `x-snapshot-age-ms` header, so the scraper can tell a fresh read from a wedged renderer. Requires a registry with `serialize()` - the extensions `createMetrics()` qualifies. The plain `app.get('/metrics', metrics.handler)` mount remains fine for normal operation; the lifeline is the degraded-day path.
