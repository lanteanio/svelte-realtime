# Aggregates

Real-time incremental aggregations. Reducers run on each event, maintaining O(1) state. They must be synchronous: load what they need before you publish the event.

```js
// src/live/stats.js
import { live } from 'svelte-realtime/server';

export const orderStats = live.aggregate('orders', {
  count: { init: () => 0, reduce: (acc, event) => event === 'created' ? acc + 1 : acc },
  total: { init: () => 0, reduce: (acc, event, data) => event === 'created' ? acc + data.amount : acc },
  avg: { compute: (state) => state.count > 0 ? state.total / state.count : 0 }
}, { topic: 'order-stats' });
```

The aggregate publishes its state to the output topic on every application event. Clients subscribe to the output topic as a regular stream. Export `init` from `realtime()`, so that [events before the first browser call](effects.md#effects) count too. While a [start value loads](#per-window-snapshots), events are kept and published as one total afterwards.

Reducers skip [source gap notices](delta-sync.md#external-change-source-gaps), so the aggregate keeps its current value and any events missed during the outage remain missing.

## Time windows

Use `windows` to give each named window its own state and output topic. Choose one of three window types.

- **`lifetime`** gives a single-state aggregate a named output and never resets on a schedule.
- **`tumbling`** closes a window at a boundary, publishes its final value, then calls `init()` for the next window.

  | Configuration | Boundary |
  | --- | --- |
  | `period` | `'minute'`, `'hour'`, `'daily'` or `'monthly'` on the local calendar in `tz`. A day can last 23 or 25 hours. A skipped hour has no window. A repeated hour shares a single window. |
  | `durationMs` and `anchor` | Fixed intervals from an epoch in milliseconds. Use `date.getTime()` for a `Date`. |

  Events check the exact wall clock in the last 50 ms before a boundary. This keeps them in the same window as `Date.now()` even if the timer runs late, unless the event loop was blocked through that interval.

  A closing value counts toward the downstream window containing its boundary. Upstream closes first at a shared boundary, whichever timer fires first. An intervening aggregate with `debounce` delays forwarding.

- **`sliding`** divides the window into `ceil(durationMs / slideMs)` buckets. Each event updates the current bucket. Every `slideMs`, the window drops the oldest bucket and starts a new one.

  Every reducer with `reduce()` needs `combine(...buckets)` to merge the active buckets. A slide publishes only when the combined value changes.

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
| `'reset'` for personal data | Discard all users' state and windows. Cancel pending debounced output and snapshot hydration. Skip earlier events that wait for the live module to load. Publish a clean seed even below the contributor threshold. |
| `'retain'` for non-personal statistics | Keep values, hydration and timers. Clear all contributor cohorts because a contributor ID may differ from the user ID. Thresholded output holds its last value until `k` contributors return. |

With `'retain'`, you guarantee all state, snapshots and outputs are free of personal data. Realtime cannot verify that guarantee.

A reset affects all tenants on the worker, regardless of `tenantId`. It advances the noise generation. Replicas must share a generation store and apply the same issued erasure token. `init()` must return non-personal serializable data without class prototypes, functions or shared memory. Isolated copies protect shared seeds. Cohorts also span tenants.

Missing policies, initialization failures and failed reset publishes return `FORGET_INCOMPLETE`. Fix the cause and retry. The `aggregateCohorts` result counts reset state holders.

Erase durable snapshots and source rows through your store and coordinate all workers before restoring. Your application must clear previously delivered browser data, replay and history caches.

<a id="privacy-k-anonymity-and-differential-privacy"></a>

## Privacy: cohort suppression and keyed noise

Use `privacy.strategy` to choose between a contributor threshold, keyed noise or both. These controls do not guarantee differential privacy.

**k-anonymity** applies to `'suppress'` and `'hybrid'`. Supply `contributor(data)` to identify contributors. It must be synchronous and return a stable id: a string, a number, or an id object, which counts by its text or its bytes. An async function is refused at declaration. A promise, and an object without a text of its own, is not counted, so the output stays held. A window needs at least `k` distinct contributors before it can publish its current value.

Below that threshold, even new subscribers see the last published value. Sending `null` or a marker would reveal that the cohort had fallen below `k`.

**Keyed noise** applies to `'perturb'` and `'hybrid'`. Both add zero-mean Laplace or Gaussian noise to selected numeric fields and refuse to publish without `realtime({ privacySecret })`. The threshold-only strategy, `'suppress'`, needs no secret.

HMAC-SHA256 derives each draw from the secret, topic, window and reset generation. The reserved tenant slot stays empty. Public inputs alone cannot reproduce a draw.

Replicas with the same secret and generation produce identical noise for the same topic, window and field. Averaging across replicas cannot cancel that noise. The limits across releases are described below.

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

Privacy controls are off unless you set `privacy`. When enabled, the options have these defaults.

| Option | Default | Effect |
| --- | --- | --- |
| `k` | `5` | Minimum number of distinct contributors for `'suppress'` and `'hybrid'`. |
| `epsilon` | `1.0` | Smaller values increase the noise scale. |
| `delta` | `1e-5` | Affects Gaussian noise only. |
| `sensitivity` | `1` | Larger values increase the noise scale. |
| `noise` | `'laplace'` | Choose `'gaussian'` for Gaussian noise. |
| `strategy` | `'hybrid'` | Combine suppression and noise. Use `'suppress'` for the threshold alone or `'perturb'` for noise alone. |
| `fields` | All numeric fields | Set `fields: ['avg']` to add noise only to `avg`. |

Both `'suppress'` and `'hybrid'` require `contributor`. These controls work with single-state aggregates and `lifetime`, `tumbling` and `sliding` windows.

Each window has its own cohort and fresh noise draw. A sliding window counts each contributor once across all active buckets.

### What noise protects

Each field has its own noise draw. Reordering keys, adding a field or skipping
a `null` or `NaN` value leaves other fields unchanged. [Upgrade all replicas
together](0.6-upgrade.md#aggregate-privacy) when moving from a release that
assigned draws by position.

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

`combineMax` and `combineMin` skip `NaN`, `null` and `undefined` buckets.
Both return 0 when there are no remaining buckets.

Hand-roll your own `combine(...buckets)` for non-trivial reducers (top-K, percentile sketches, custom shapes).

## Per-window snapshots

Use `snapshot` for a single total. It also supplies a fallback for a window named `lifetime`. For windowed aggregates, pass `snapshots` keyed by window name. Each window loads independently when registered.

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

Return `{}`, `null` or no value if there is no saved state. The aggregate then goes on with what it has counted. Readers wait for the first attempt. Starting at the call to the loader, Realtime keeps the newest 10,000 events, at most about 64 MB of data, per read. It reports any discarded events and folds the rest over the saved value in order. If events arrived, subscribers receive one update, subject to debounce and the privacy policy. Plain objects and arrays in a kept event are copied. A class instance, for example a database document, is not, so do not change it after publishing it.

An event published while the loader runs can already be in the value it returns, and then it counts twice. On a busy topic the total is often one or two too high after a start, and more so the longer the query waits for its connection. If the total must be exact, use a [derived stream](derived-streams.md) that queries it.

An aggregate can be exact too if the transaction that changes the amount also gives the event the next number. Read the amount and the last number in one query, keep both in one field, and skip the events the loaded amount already contains:

```js
import { live } from 'svelte-realtime/server';

export const revenue = live.aggregate('orders', {
  total: {
    init: () => ({ amount: 0, loaded: 0 }),
    reduce: (total, event, order) =>
      order.number > total.loaded ? { ...total, amount: total.amount + order.amount } : total
  }
}, {
  topic: 'revenue',
  snapshot: () => db.query('select amount, last_number as loaded from revenue').then(r => ({ total: r[0] }))
});
```

Leave `loaded` as it was read. Events from several servers can arrive out of order, so a reducer that raises it with every event would skip the late ones.

If a read fails, readers get the local count from `init()` plus incoming events. Realtime reports the first failure to `onError('aggregate', error)` and the operational sink. It waits ten seconds before broadcasting the local count. Reads retry after 1, 2, 4, 8 seconds and so on up to 60 seconds. A successful retry replaces the local count with the new snapshot plus events since that retry began.

After 60 seconds without an answer, readers and broadcasts proceed immediately. The outstanding read can still supply its value. Set a query timeout in the loader if a stalled read should fail and retry.

A server that is told to stop does not try the loader again. If it still holds broadcasts back, it sends nothing for that aggregate until it ends.

A tumbling window that closes during a read discards its pending snapshot and events without sending a closing value. The next period starts from `init()`. Sliding windows keep counting during other reads. Their buckets depend on wall-clock boundaries and cannot be restored.

## Reducers that throw

A reducer runs after its event has gone out, so an error in it never fails the publish. Subscribers, other servers and other watchers still get the event. The aggregate counts it in all of its fields or in none, and each window of a windowed aggregate decides on its own. `onError('aggregate', error, { kind, path })` and the `reactive.watcher.failed` event report the error once per event and aggregate.

Return a new value from `reduce()`. If a reducer changes its state object in place and then it or a later reducer throws, that change stays.

## Cluster mode

Every worker counts the events that reach it. Events from other workers arrive [only through a bus](clustering.md#what-server-code-sees-of-other-workers).

Ordinary aggregate outputs relay by default, even to workers that follow only the output. A slide publishes only when the combined value changes.

Set `relayOutput: false` only if all serving workers start with equivalent state and process the same source events in the same order. Each worker then publishes only to local subscribers and watchers.

By default every worker counts and publishes, so N workers send the same result N times. A worker that has just started, or that missed events while the bus was down, sends its own low count over the right one. With `leaderOnly: true` only the worker elected by `realtime({ bus, leader })` publishes. The others keep counting so that one of them can take over. See [multi-node deployments](effects.md#multi-node-deployments).

A restarted worker counts from `init()` and publishes that count if it becomes leader. Give the aggregate a [start value](#per-window-snapshots) to prevent this. It is loaded once, so it does not bring back events that were missed later: with `leaderOnly` every page then follows the count of the leader, right or wrong. For a number that has to be exact, use a [derived stream](derived-streams.md) that queries the total. A new page on another worker first gets the count of that worker. `leaderOnly` cannot be combined with `relayOutput: false`.

See [aggregate cluster delivery](0.6-upgrade.md#aggregate-cluster-delivery) for snapshot and rollout requirements.

## Capacity bound

`MAX_AGGREGATE_BUCKETS` limits each sliding window to 1,000 buckets by default. A 10-hour window with 1-minute slides uses 600 buckets. A 1-second window with 1 ms slides uses exactly 1,000 and still fits.

If a window exceeds the limit, registration fails with an error naming the window. Increase `slideMs` or shorten `durationMs`.
