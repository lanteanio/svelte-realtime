# Aggregates

Real-time incremental aggregations. Reducers run on each event, maintaining O(1) state.

```js
// src/live/stats.js
import { live } from 'svelte-realtime/server';

export const orderStats = live.aggregate('orders', {
  count: { init: () => 0, reduce: (acc, event) => event === 'created' ? acc + 1 : acc },
  total: { init: () => 0, reduce: (acc, event, data) => event === 'created' ? acc + data.amount : acc },
  avg: { compute: (state) => state.count > 0 ? state.total / state.count : 0 }
}, { topic: 'order-stats' });
```

The aggregate publishes its state to the output topic on every event. Clients subscribe to the output topic as a regular stream.

## Time windows

Pass a `windows` option to maintain one state slice per declared window with its own output topic. Three window types:

- **`lifetime`** - never resets. Equivalent to a single-state aggregate, exposed as a named output for symmetry.
- **`tumbling`** closes a window at a boundary, publishes its final value, then calls `init()` for the next window.

  | Configuration | Boundary |
  | --- | --- |
  | `period` | `'minute'`, `'hour'`, `'daily'` or `'monthly'` on the local calendar in `tz`. A day can last 23 or 25 hours. A skipped hour has no window. A repeated hour shares a single window. |
  | `durationMs` and `anchor` | Fixed intervals from an epoch in milliseconds. Use `date.getTime()` for a `Date`. |

  Events check the exact wall clock in the last 50 ms before a boundary. This keeps them in the same window as `Date.now()` even if the timer runs late, unless the event loop was blocked through that interval.

  A closing value counts toward the downstream window containing its boundary. Upstream closes first at a shared boundary, whichever timer fires first. An intervening aggregate with `debounce` delays forwarding.
- **`sliding`** - hop-window. `durationMs + slideMs` partitions state into `ceil(durationMs / slideMs)` hop buckets. Each event reduces into the current hop; on each slide tick, drop the oldest bucket and start a new one. Slides that leave the combined value unchanged publish nothing. Reducers MUST provide a `combine(...buckets)` field so cross-bucket state can be recomputed.

```js
import { live, combineCounts } from 'svelte-realtime/server';

export const trending = live.aggregate('events:view', {
  counts: {
    init: () => ({}),
    reduce: (acc, event, data) => event === 'viewed'
      ? { ...acc, [data.itemId]: (acc[data.itemId] ?? 0) + 1 }
      : acc,
    combine: combineCounts
  },
  top: {
    compute: (state) => Object.entries(state.counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([itemId, count]) => ({ itemId, count }))
  }
}, {
  topic: 'events:view:topk',
  windows: {
    last10min: { type: 'sliding',  durationMs: 600_000, slideMs: 30_000 },
    today:     { type: 'tumbling', period: 'daily',   tz: 'UTC' },
    thisMonth: { type: 'tumbling', period: 'monthly', tz: 'UTC' },
    lifetime:  { type: 'lifetime' }
  }
});
```

The client gets a namespace keyed by window name. This example publishes to `events:view:topk:last10min`, `events:view:topk:today`, `events:view:topk:thisMonth` and `events:view:topk:lifetime`.

```svelte
<script>
  import { trending } from '$live/topk';
</script>

<h2>Last 10 min</h2>
<ul>{#each trending.last10min.current?.top ?? [] as row}<li>{row.itemId}: {row.count}</li>{/each}</ul>

<h2>Today</h2>
<ul>{#each trending.today.current?.top ?? [] as row}<li>{row.itemId}: {row.count}</li>{/each}</ul>
```

## Erasure policies

Choose a `forget` policy for every aggregate.

| Policy | Effect of `live.forget()` |
| --- | --- |
| `'reset'` for personal data | Discard all users' state and windows. Cancel pending debounced output and snapshot hydration. Publish a clean seed even below the contributor threshold. |
| `'retain'` for non-personal statistics | Keep values, hydration and timers. Clear all contributor cohorts because a contributor ID may differ from the user ID. Thresholded output holds its last value until `k` contributors return. |

With `'retain'`, you guarantee all state, snapshots and outputs are free of personal data. Realtime cannot verify that guarantee.

A reset affects all tenants on the worker, regardless of `tenantId`. It advances the noise generation. Replicas must share a generation store and apply the same issued erasure token. `init()` must return non-personal serializable data without class prototypes, functions or shared memory. Isolated copies protect shared seeds. Cohorts also span tenants.

Missing policies, initialization failures and failed reset publishes return `FORGET_INCOMPLETE`. Fix the cause and retry. The `aggregateCohorts` result counts reset state holders.

Erase durable snapshots and source rows through your store and coordinate all workers before restoring. Your application must clear previously delivered browser data, replay and history caches.

<a id="privacy-k-anonymity-and-differential-privacy"></a>

## Privacy: cohort suppression and keyed noise

The `privacy` option controls publication through a contributor threshold and statistical perturbation. These controls do not establish a differential privacy guarantee. Choose their behavior with `strategy`:

- **k-anonymity** (`'suppress'` / `'hybrid'`) - the aggregate is not published until at least `k` DISTINCT contributors have fed the window, counted via `contributor(data)`. Below the threshold the last published value is held; it is never replaced with `null` or a marker, because "the cohort just dropped below k" is itself the signal k-anonymity exists to hide. A fresh subscribe also sees the held value, never the live below-k aggregate.
- **keyed noise** (`'perturb'` / `'hybrid'`) adds zero-mean Laplace or Gaussian noise to selected numeric fields. HMAC-SHA256 derives the draws from the operator's `realtime({ privacySecret })` and the topic, window and reset generation; the reserved tenant seed slot is currently empty.

  Replicas sharing that secret and generation emit identical draws, so subscribers cannot average independent replica noise (averaging across releases is covered by the statistical contract below). Public inputs alone cannot reproduce the draws. A noise strategy refuses to publish without the secret; threshold-only (`'suppress'`) aggregates need no secret.
<!-- doc-code: ambient names="live" -->
```js
export const salaryByDept = live.aggregate('salary:reported', {
  avg: { init: () => ({ sum: 0, n: 0 }), reduce: (s, e, d) => ({ sum: s.sum + d.amount, n: s.n + 1 }), compute: (s) => s.n ? s.sum / s.n : 0 }
}, {
  topic: 'salary:by-dept',
  privacy: {
    strategy: 'hybrid',          // k-anon AND noise (the default)
    k: 5,                        // hold until >= 5 distinct contributors
    epsilon: 1.0,                // smaller epsilon = more noise; not a budget
    contributor: (d) => d.userId // who fed this event (for the k-anon cohort)
  }
});
```

Defaults: `k: 5`, `epsilon: 1.0`, `delta: 1e-5` (Gaussian), `sensitivity: 1`, `noise: 'laplace'`, `strategy: 'hybrid'`. `suppress` and `hybrid` require `contributor`; `perturb` is noise-only. Restrict noise to specific fields with `fields: ['avg']` (default: all numeric fields). Works across single-state and `lifetime` / `tumbling` / `sliding` windows (each window has its own cohort; a fresh window draws fresh noise; sliding counts the distinct-contributor union across active buckets). Default off - aggregates without `privacy` are unchanged.

### What noise protects

Noise stays constant within a window. Differences between releases reveal exact changes, and one known value reveals the offset for that field throughout the window and generation. Single-state and lifetime aggregates reuse their offset until an erasure reset.

A sliding window draws fresh noise only when a slide changes the value. Idle slides publish nothing. A continuous subscriber can still link changing slides, learn exact bucket changes and average independent draws over many slides.

`epsilon`, `delta` and `sensitivity` set the noise scale. Contributions are unbounded and there is no composition accounting. These statistics carry no differential privacy guarantee.

### Generations and recovery

Standalone resets change a worker-local generation. Production warns once if a reset aggregate uses local generations without a cluster signal.

Clusters need `realtime({ aggregateGenerationStore })`. Cluster coordination issues one token across workers and retries. With application-managed delivery, pass the same `aggregateErasure` to every worker-scoped call. See [generation storage](aggregate-generations.md) for bootstrap and ordering.

Restoring a snapshot restores reducer state. Output stays on hold until `k` distinct contributors arrive again through live events.

## Built-in `combine` helpers

For the common reducer shapes:

| Helper            | Reducer state shape          |
|-------------------|------------------------------|
| `combineSum`      | `number`                     |
| `combineMax`      | `number`                     |
| `combineMin`      | `number`                     |
| `combineCounts`   | `Record<string, number>`     |
| `combineMerge`    | `Record<string, any>` (last-write-wins per key) |

Hand-roll your own `combine(...buckets)` for non-trivial reducers (top-K, percentile sketches, custom shapes).

## Per-window snapshots

The single `snapshot` option only restores the single-state form. For windowed aggregates, pass `snapshots` keyed by window name - each restores one window's state on registration in parallel:

```js
const aggregateOptions = {
  topic: 'events:view:topk',
  snapshots: {
    today:    () => db.query('select counts_json from topk_daily where day = today()').then(r => r[0]?.counts_json ?? {}),
    lifetime: () => db.query('select counts_json from topk_lifetime').then(r => r[0]?.counts_json ?? {})
  },
  windows: { /* ... */ }
};
```

Sliding windows are not snapshot-restorable - their bucket boundaries are tied to wall-clock time and would not survive a restart coherently. Pass tumbling and lifetime here.

## Cluster mode

Ordinary aggregate outputs relay by default, including to workers that follow only the output. Use `relayOutput: false` only when every serving worker folds the same ordered source events from equivalent starting state. Those workers publish only to local subscribers and watchers. Slides that leave the combined value unchanged publish nothing. See [aggregate cluster delivery](0.6-upgrade.md#aggregate-cluster-delivery) for snapshot and rollout requirements.

## Capacity bound

`MAX_AGGREGATE_BUCKETS` (default 1000) caps a single sliding window's hop-bucket count. A 10-hour sliding window with 1-minute slides allocates 600 buckets - well under the cap. Misconfigurations like a 1ms slide on a 1s window (1000 buckets) are caught at registration with a clear error pointing at the relevant window name.
