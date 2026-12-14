# Error reporting

## Operational event sink

Unexpected RPC, binary RPC, upload, cron, alarm, derived, effect, polling, webhook-delivery, and webhook dead-letter failures always emit one structured production event. Canonical one-line JSON console diagnostics are the default; install a process-wide sink to route records to your logger or collector:

```js
import { setOperationalEventSink } from 'svelte-realtime/server';

const restore = setOperationalEventSink((record) => {
  logger[record.severity]({ operationalEvent: record });
});
```

The sink is shared with `svelte-adapter-uws` and its extensions in the same
process. A sink that throws or rejects fails over to console, so it cannot hide
the root cause. Existing `onError` callbacks still run alongside it.

The returned disposer unregisters only its own installation: nested
registrations resume the newest sink that is still active, and disposing an
older registration out of order can never resurrect it later.

A direct
`.load()` failure that returns its configured fallback emits
`direct-call.fallback.used` even when no `onError` observer is configured.

The sink also reports failures in shutdown handlers, lazy registration and
configuration, document persistence, cron and alarm leader checks, alarm
polls, and smooth tick and empty callbacks. It reports skipped alarm misfires
and empty dynamic derived sources. Aggregate window and room history capture
failures use the same sink.

These events identify errors, topics and
paths with worker-local references when a string is available. You can group
repeat failures within that worker without logging the original text. A
document's `onError` callback still receives the original failure. A failing
smooth tick reports once per record.

## onError hook

Both `handleRpc` and `createMessage` accept an `onError` callback for non-LiveError exceptions. `LiveError` throws are expected errors sent to the client; everything else is an unexpected failure.

The callback is an application observer; the operational sink emits independently.
<!-- doc-code: ambient names="createMessage,realtime" -->
```js
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  onError(path, error, ctx) {
    sentry.captureException(error, {
      tags: { rpc: path },
      user: { id: ctx.user?.id }
    });
  }
});
```

## Standalone onError

Use the standalone `onError` function for cron jobs, effects, derived streams and `live.smooth()` tick callbacks. For an effect or derived recomputation, the first argument stays `'effect'` or `'derived'`. An optional third argument, `{ kind, path }`, identifies the registered export, such as `dashboard/stats`. Every dynamic instance shares this path. A smooth failure passes the topic name and the adapter's `SmoothDrainError`, whose `cause` is the thrown value, after the tick has delivered its `partial` output.

```js
import { onError } from 'svelte-realtime/server';

onError((path, error) => {
  sentry.captureException(error, { tags: { live: path } });
});
```

> `onCronError` still works but is deprecated - use `onError` instead.

## Dev-mode publish rate warning

In development, the framework samples `platform.pressure.topPublishers` at a configurable interval and logs a one-shot warning per topic when message rate crosses a threshold. Suggests `coalesceBy` and `volatile: true` mitigations and suppresses automatically when the topic is already configured with either.

```js
import { live } from 'svelte-realtime/server';

// Defaults: enabled, threshold 200 events/sec, intervalMs 5000
live.publishRateWarning({ threshold: 500, intervalMs: 10_000 });

// Disable entirely
live.publishRateWarning(false);
```

Production builds constant-fold the activation branch to dead code - zero overhead. The sampler runs once per platform on the first ctx-helpers cache miss; per-publish cost is unchanged. Topics already in `_topicCoalesce` or `_topicVolatile` are skipped (the user has already addressed them).

The client emits the same hint from the receiving side: in development it measures each stream's inbound frame rate and logs one warning per topic when it crosses the threshold, suggesting `coalesceBy` / `volatile` and linking the same guide. Streams declared with `coalesceBy` are suppressed; silence it everywhere with `configure({ publishRateHint: false })`. Production builds strip the client hint entirely (`import.meta.env`-gated), leaving zero residue on the inbound dispatch path.

## Dev-mode silent-topic warning

In development, the framework arms a one-shot timer when a stream first subscribes to a topic. If no events arrive within `thresholdMs` (default `30000`), it logs a warning naming the topic and the common causes:

```
[svelte-realtime] Topic 'audit:org-1' has subscribers but no events arrived within 30000ms.
  Common causes:
    - missing pg_notify trigger on the underlying table
    - no ctx.publish() call in the relevant handler
    - intentionally low-traffic topic (extend threshold or suppress)
  Configure: live.silentTopicWarning({ thresholdMs: 60000 })
  Suppress:  live.silentTopicWarning({ suppress: ['audit:org-1'] })
  Disable:   live.silentTopicWarning(false)
  See: https://svti.me/silent-topic
```

```js
import { live } from 'svelte-realtime/server';

// Lower the bar (default 30s)
live.silentTopicWarning({ thresholdMs: 5000 });

// Suppress per-topic for known-quiet streams (admin views, scheduled reports)
live.silentTopicWarning({ suppress: ['admin:audit', 'cron:reports'] });

// Disable globally
live.silentTopicWarning(false);
```

Topics starting with `__` (system topics: `__realtime`, `__signal:*`, `__custom`) are always skipped automatically; you don't need to add them to `suppress`. Each topic warns at most once per process; the warning never fires for a topic that has been live, and re-subscribing after a warn does not re-fire. Hard-gated to development - production builds constant-fold the activation branch to dead code, so apps not in dev mode pay zero cost regardless of configuration.

The watchdog reuses the same lifecycle hooks as the staleness watchdog (`staleAfterMs`): arms on first sub for the topic, observed on every publish, disarms on last unsub. Apps using both features share the per-topic timer machinery without paying twice.

## Per-stream `onError` for loader observability

For streams whose loader can fail, add `onError(err, ctx, topic)` to the stream options. See [Stream lifecycle hooks](stream-lifecycle.md) for the full pattern. Per-stream observers fire alongside the global `onError` setter, not instead of it.
