# Error reporting

## Operational event sink

Realtime writes a structured event to the console as one line of JSON for
each unexpected failure in production. This covers RPCs (including binary
calls), uploads, cron jobs, alarms, derived streams, effects, polling,
webhook delivery and webhook dead-letter handling.

Use `setOperationalEventSink` to send the records to your logger or collector.

```js
import { setOperationalEventSink } from 'svelte-realtime/server';

const restore = setOperationalEventSink((record) => {
  logger[record.severity]({ operationalEvent: record });
});
```

The sink applies to the whole process, including `svelte-adapter-uws` and
its extensions. If the sink throws or rejects, the console receives the
original event. Your `onError` callbacks still run.

Call `restore()` to remove this registration. The most recent active sink
takes over. You can remove registrations in any order without bringing
back a sink you already removed.

Other events can help explain missing results.

- If a direct `.load()` fails and returns its configured fallback, the sink
  receives `direct-call.fallback.used` even without an `onError` observer.
- The sink reports failures in shutdown handlers, lazy registration and
  configuration, document persistence, aggregate windows and room history
  capture. A document's `onError` still receives the original failure.
- Failures during cron and alarm leader checks and alarm polls go to
  the sink. It also reports skipped alarm misfires and dynamic derived
  streams with no sources.
- Smooth reports failures in its tick and empty callbacks. A failing
  `onTick` emits `smooth.tick.failed` once per record.

When error text, a topic or a path is available as a string, these
diagnostics use a worker-local reference. You can group repeat failures
on that worker without logging the original text. The events about a live
module that does not load name its path, such as `jobs/cleanup`.

### Finding the line of an error

An event says what failed, not where it was thrown. In development
(`NODE_ENV` is not `production`) the stack of the error follows on the
console. This covers calls, binary calls, uploads, derived streams, effects,
cron jobs, the `leader` of `configureCron`, a direct call that returns its
fallback, and a live module that does not load. A `LiveError` of a call is an
expected answer and has no stack here. Only the stack is printed, no other field of the error, and once
per error object. It goes to the console also when a sink takes the events.
The sink does not receive it.

In production an `onError` receives the original error with its stack:

| Failure | Who hears of it |
|---|---|
| call, stream, binary call, upload, a live module that a call loads | `onError` of [`createMessage` or `handleRpc`](#onerror-hook) |
| derived stream, effect, cron job | the [standalone `onError`](#standalone-onerror) |
| direct call that returns its fallback | `onError` in the options of that call |
| `leader` of `configureCron`, a live module that is loaded at the start | nobody, only the events `cron.leader.failed` and `lazy.registration.failed`, which carry no error text |

For the last row, run the app with `NODE_ENV=development` to see the stack.

## Reporters that fail

Every `onError` on this page, the `onError` of a document and the `onFailure` of an outbound webhook may be async. Nobody waits for it, and a throw or a rejection is ignored. If your monitoring service is down, calls are still answered and the server keeps running.

Most failures also produce an operational event, so they are not lost with the reporter. These reach only the reporter: a failed background reload, a `piiRedact` that throws, a `transform` or `coalesceBy` that throws during a publish, a refused oversized batch, and `live.smooth()` once a standalone handler is set.

## onError hook

Pass `onError` to `handleRpc` or `createMessage` to report unexpected
exceptions to your application. A thrown `LiveError` is an expected error
that goes to the client. Other exceptions reach the callback and produce
an operational event independently.
<!-- doc-code: ambient names="createMessage,realtime" -->
```js
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  onError(path, error, ctx) {
    sentry.captureException(error, {
      tags: { rpc: path },
      user: { id: ctx?.user?.id }
    });
  }
});
```

## Standalone onError

Register `onError` from `svelte-realtime/server` to observe cron jobs,
effects, derived recomputations, aggregates and
`live.smooth()` tick callbacks.

```js
import { onError } from 'svelte-realtime/server';

onError((path, error, source) => {
  sentry.captureException(error, { tags: { live: source?.path ?? path } });
});
```

For an effect, a derived recomputation or an aggregate, the first argument
is `'effect'`, `'derived'` or `'aggregate'`. The optional third argument,
`{ kind, path }`, identifies the registered export. All dynamic instances of `dashboard/stats`, for
example, report that same path.

An aggregate reports each event whose reducer, computed field or output
fails. See [reducers that throw](aggregates.md#reducers-that-throw). It also
reports the first failure of a [snapshot loader](aggregates.md#per-window-snapshots),
or that it gave no answer for 60 seconds. The tries that follow are not
reported again.

When a Smooth drain fails, the tick delivers its `partial` output first.
The callback then receives the topic name and the adapter's
`SmoothDrainError`. Read `cause` for the original thrown value.

> `onCronError` is deprecated. Existing calls still work. Use `onError`
> for new code.

## Dev-mode publish rate warning

In development the server checks `platform.pressure.topPublishers` every
5000 ms by default. When a topic reaches 200 events per second, the warning
suggests `coalesceBy` to keep the latest value per key or `volatile: true`
to drop messages under backpressure. Tune both the rate and the interval
with `live.publishRateWarning`.

```js
import { live } from 'svelte-realtime/server';

// Defaults: enabled, threshold 200 events/sec, intervalMs 5000
live.publishRateWarning({ threshold: 500, intervalMs: 10_000 });

// Disable entirely
live.publishRateWarning(false);
```

The first miss in the context helper cache starts one sampler per platform.
It reads rates the adapter already collected, so individual publishes do
no extra sampling. The server skips topics registered in `_topicCoalesce`
or `_topicVolatile`.

The client counts incoming frames per stream. At 200 events per second
it suggests `coalesceBy` or `volatile` and links to the same guide as the
server. It skips streams declared with `coalesceBy`. Use
`configure({ publishRateHint: false })` to disable all client rate hints.

Both sides warn once per topic while its entry remains in their bounded
warning history. Production builds remove the server activation branch
and the client's `import.meta.env` check and hint from frame dispatch.

## Dev-mode silent-topic warning

A subscription that never receives an event can point to a missing
publisher. In development the first subscriber starts a timer for that
topic. After `thresholdMs` (default `30000`) without a publish, the console
names the topic and suggests what to check.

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

System topics starting with `__`, including `__realtime`, `__signal:*` and
`__custom`, are always exempt. Use `suppress` for your own quiet topics.

The warning follows the same subscription and publish hooks as
`staleAfterMs`. The first publish cancels the timer, as does the last
subscriber leaving. A topic that has already warned stays quiet across
resubscriptions while the process retains its warning history.

Production builds remove the activation branch regardless of your settings.

## Per-stream `onError` for loader observability

To observe a specific loader, set `onError(err, ctx, topic)` in the stream
options. Both this observer and the global `onError` run. See
[Stream lifecycle hooks](stream-lifecycle.md) for an example.
