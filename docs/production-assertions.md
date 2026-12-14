# Production assertions

`svelte-realtime` instruments each internal invariant with `assert(cond, category, context)`. Behavior:

- **In production**, a violation increments an in-memory per-category counter, fires the Prometheus counter `svelte_realtime_assertion_violations_total{category,severity}` with `severity="soft"` (when `live.metrics(...)` is wired), and logs one `[lantean/diagnostic source=svelte-realtime component=runtime.assertion event=invariant.violated severity=warn]` line at `console.error`. The assert does NOT throw - a thrown exception inside a publish hot-path microtask or a subscribe callback could leave a half-applied bookkeeping update or a corrupted index. Counter + log give observability without the corruption risk.
- **In test mode** (`process.env.VITEST` or `NODE_ENV === 'test'`) the assert THROWS so vitest surfaces the failure as a normal test error.

There is also a **hard tier**, `fatal(cond, category, context)`, for genuinely unrecoverable server state where continuing risks silent misdelivery.

It records the same per-category counter and Prometheus series with `severity="fatal"` (matching the canonical diagnostic's `severity=fatal`; use `sum by (category)` to aggregate both severities), but in production it schedules a deferred worker termination with exit code 78 once the current callback frame unwinds, so the supervisor restarts the worker from clean state rather than letting it mis-route publishes; in test mode it throws. On the client it degrades to the log + counter only (there is no worker to terminate).

Collectors should normalize these lines with `parseDiagnostic()` from
`svelte-adapter-uws/observability`. During the 0.6 compatibility window it
also recognizes the former `[svelte-realtime]`, `[realtime/assert]`, and
`[realtime/fatal]` families, allowing mixed-version processes to share one
collector while current emitters use only the canonical grammar.

Diagnostic `message` text is fixed package-owned English. RPC paths,
correlation IDs, and error details remain in structured `attributes` under
stable `event` identities. The physical console line uses visible ASCII
escapes for controls, bidirectional formatting characters, and non-ASCII text;
parsing restores the exact attribute values. HTML dashboards must escape each
decoded value and wrap it in `<bdi dir="auto">` before display.

Categories are stable strings prefixed `realtime/<module>.<invariant>` (so the Prometheus label cardinality is bounded and stays separate from the adapter's `framework_assertion_violations_total` and `svelte-adapter-uws-extensions`'s `extensions_assertion_violations_total`). Today's categories:

| Category                                              | Where                                       |
| ----------------------------------------------------- | ------------------------------------------- |
| `realtime/subscription.bookkeeping.ws-was-tracked`    | Subscribe rollback: forward/reverse subscription indexes agree (**hard tier**: terminates the worker) |
| `realtime/push-registry.entry-tracked`                | Close hook: registry entry exists for userId |
| `realtime/lock.waiter.shape`                          | Dequeued lock waiter has resolve+reject     |
| `realtime/optimistic.queue.serverValue-iff-nonempty`  | Server-merge path: `_serverValue` set when queue non-empty |
| `realtime/optimistic.queue.drain-precondition`        | `_drainQueue` called only with empty queue  |
| `realtime/optimistic.queue.entry.shape`               | Settle path: queue entry has expected fields |

Read the live counter map programmatically:

```js
import { getAssertionCounters } from 'svelte-realtime/server';

const assertionTimer = setInterval(() => {
  for (const [category, count] of getAssertionCounters()) {
    if (count > 0) console.warn(`assertion ${category}: ${count} violations`);
  }
}, 60_000);
assertionTimer.unref(); // monitoring alone does not keep the Node process alive
```

The client-side assert helper is exported from `svelte-realtime/client` with the same shape (sans Prometheus wiring - the browser has no metrics registry; use the in-memory counter or log shipping instead).
