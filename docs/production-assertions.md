# Production assertions

`svelte-realtime` checks internal invariants with `assert(cond, category, context)`. A failed check increments an in-memory counter for that category and writes one line to `console.error`.

Look for the prefix `[lantean/diagnostic source=svelte-realtime component=runtime.assertion event=invariant.violated severity=warn]`.

A failed `assert` lets production code continue. Throwing inside a publish microtask or subscribe callback could leave an update half applied or corrupt an index.

Realtime uses `fatal(cond, category, context)` when the server can no longer route publishes safely. A fatal failure increments the same counter and logs a diagnostic with `severity=fatal`.

- On a production server, the worker exits with code 78 after the current callback returns. The supervisor can then restart it with clean state.
- In the browser, a fatal failure only logs and increments the counter.
- In test mode (`process.env.VITEST` or `NODE_ENV === 'test'`), both checks throw so Vitest reports the failure.

With `live.metrics(...)` enabled, both checks increment `svelte_realtime_assertion_violations_total{category,severity}`. The metric uses `severity="soft"` for `assert` and `severity="fatal"` for `fatal`. Use `sum by (category)` to combine the two.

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
