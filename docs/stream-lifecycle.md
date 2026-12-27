# Stream lifecycle hooks

Use `onSubscribe` and `onUnsubscribe` in stream options to run logic when clients join or leave a stream, for example to run an upstream feed only while somebody watches.
<!-- doc-code: ambient names="live" -->
```js
export const prices = live.stream('prices', async (ctx) => {
  return db.prices.list();
}, {
  merge: 'crud',
  key: 'id',
  onSubscribe(ctx, topic) {
    startUpstreamFeed(topic); // runs for every subscriber, so it does nothing when the feed is on
  },
  onUnsubscribe(ctx, topic, remainingSubscribers) {
    if (remainingSubscribers === 0) stopUpstreamFeed(topic);
  }
});
```

Both hooks run once per tab, not once per user. To show who is online, use [room presence](rooms.md) or the [example with a plain stream](merge-strategies.md#presence).

`onSubscribe` fires after `ws.subscribe(topic)` and before the loader runs. `onUnsubscribe` fires in real time when a client unsubscribes from a topic, and also when the WebSocket closes for any remaining topics. Export both hooks from your `hooks.ws.js`:

```js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
```

`onUnsubscribe` works for static and dynamic topics. For each dynamic subscription the server remembers which stream to notify. `unsubscribe` handles a topic as soon as the client drops it. At disconnect, `close` handles only the topics still active, so the hook runs once.

`live.aggregate` and `live.derived` accept the same hooks, including per-window aggregate outputs. Their `onSubscribe` runs after the initial snapshot or replay succeeds. Authorization probes and failed loads do not announce an observer. The subscribe reply and any pending release wait for this hook, so keep its work bounded.

A rejected observer hook emits `stream.observer.failed`. The subscription keeps its outcome and the hook is not retried.

Each attachment gets a release. This includes a successful entry rolled back when the registry changes before the batch finishes. Track repeated attachments on one socket separately, since `remainingSubscribers` counts other sockets on this worker.

For demand-driven work, keep an expiring lease per worker and resolved topic while any local attachment remains. Include observers on replicas that do not hold leadership.

## Write your own unsubscribe hook

A custom `unsubscribe` export replaces the one from Realtime. Call the original from yours:

```js
// src/hooks.ws.js
import { unsubscribe as realtimeUnsubscribe } from 'svelte-realtime/server';

export function unsubscribe(ws, topic, ctx) {
  myPlugin.hooks.unsubscribe(ws, topic, ctx);
  realtimeUnsubscribe(ws, topic, ctx);
}
```

Without that call nothing is cleaned up until the socket closes. Lobby counts stay too high, presence never publishes `leave` and a room keeps its old owner.

The same applies to a custom `close` hook. Call `pushHooks.close(ws, ctx)` or the exported `close` from yours.

## Count remaining subscribers

The third argument, `remainingSubscribers`, counts the other WebSockets still subscribed to the stream topic on this worker at the moment the hook runs. When several sockets leave at once, only the last hook gets zero. The hook of a socket that leaves before its `onSubscribe` has ended runs after that and can get zero once more, so stopping has to tolerate a second call. When the count reaches zero you can stop upstream work such as CDC, polling or external pub/sub feeds, subject to the attachment rules above.

Existing `(ctx, topic) => ...` handlers ignore the extra argument.

## Staleness watchdog and per-stream `onError`

Set `staleAfterMs` when a source might go quiet, for example after a CDC disconnect, a stalled poll or a cache eviction. Every event on the topic restarts the window. On a direct local `publish()` without replay, a bus or a custom wrapper, the server records activity once. It does not matter whether it comes from a handler, `publish()`, another server on the bus or a [database trigger](postgres-notify.md).

If the timer expires, the loader runs again and broadcasts a `refreshed` event. All client merge strategies replace the entire state with the result.
<!-- doc-code: ambient names="live" -->
```js
export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId),
  {
    merge: 'crud',
    key: 'id',
    staleAfterMs: 30_000,
    onError: (err, ctx, topic) => log.warn({ err, topic }, 'audit stream error')
  }
);
```

Watchdog state is per-topic. Multiple subscribers share one timer; the timer arms on the first subscribe and clears when the last subscriber leaves. With `CLUSTER_WORKERS` and no bus, a worker does not notice events that another worker publishes.

The reload runs once under one current subscriber's `ctx` and `args` (skipping subscribers refused with `UNAUTHENTICATED` or `FORBIDDEN` to try the next binding; `onError` fires only on non-auth errors or if every binding is refused) and broadcasts `refreshed` to every subscriber of the topic.

Because the broadcast is shared, `staleAfterMs` and `invalidateOn` require topic-identical loader output: scope the topic per viewer (for example `live.stream((ctx) => 'inbox:' + ctx.user.id, loader, { access: live.access.owner() })`) for viewer-specific data, and do not combine them with per-subscriber pipe transforms such as `pipe.filter` (refused at declaration; a dev heuristic also warns on direct `ctx.user`/`ctx.ws` reads).

`onError(err, ctx, topic)` observes loader failures on initial subscribe, staleness reload and `.load()` during SSR. It may be async: the server does not wait for it, ignores its failure and preserves the original error. A publish in the handler does not start the reload that failed again. If it publishes after an `await`, return the promise, as an `async` handler does.

To signal degraded service for a topic, publish a system event from the handler.

```js
onError: (err, ctx, topic) => {
  ctx.publish(`__system:${topic}`, 'degraded', { reason: err.message });
}
```

### Changes during a reload

A row that is created, changed or deleted while the loader of a reload runs may be missing from what the loader has read. The server notices such events and runs the loader once more. One `staleAfterMs` window or `invalidateOn` trigger therefore costs at most two loader runs.

If the topic is still busy during the second run, the server puts these events on top of the result before it broadcasts `refreshed`. It keeps the newest 1,024 events, up to 4 MiB. On a busy `latest` stream, an event that your loader returns with other fields or values is then listed twice.

With several servers, an event counts when it reaches the server that runs the loader before that server broadcasts the result. A change made on another server in the last moments before the broadcast can still be missing there until the row changes again or the next reload.

When another server or your own `refreshed` event replaces the list during a `staleAfterMs` reload, the result of that reload is not sent. An `invalidateOn` reload keeps the list that your app published on the same server during its last run, with the events that came after it. A list from another server does not count there: publish it before the trigger, or trigger the reload again after it.

## Topic-driven invalidation

For changes such as bulk operations or server-side recomputation, declare an `invalidateOn` pattern to reload live streams after a matching application publication:
<!-- doc-code: ambient names="live" -->
```js
export const todos = live.stream('todos', loadTodos, {
  merge: 'crud',
  invalidateOn: 'todos:*'
});

// Anywhere in your live functions:
ctx.publish('todos:bulk-imported', 'created', { count: 42 });
// -> matches 'todos:*', the todos loader reruns, the result is broadcast
//    as a 'refreshed' event, and every subscriber gets the new state.
```

`invalidateOn` accepts a single string or an array of strings. `*` matches one or more characters, and other regex specials are escaped. Accepted calls to `ctx.publish`, members of `ctx.batch` or `ctx.publishBatched`, exported `publish`, inbound webhooks, and cron return-value publications trigger matching reloads after projection or redaction.

Matching several patterns triggers one reload on the publishing worker, even when the source topic has no subscribers. Raw adapter publishes, incoming cluster relay events, and the deferred `ctx.publishThrottled` and `ctx.publishDebounced` helpers bypass invalidation.

Reloads use a current subscriber's `ctx` and arguments. As with the staleness watchdog, the server skips subscribers refused with `UNAUTHENTICATED` or `FORBIDDEN`. It applies the configured initial `transform` and publishes `refreshed` on the stream's topic. The client replaces its entire state.

Several matching patterns still count as one publication per stream and topic. Matches during a reload schedule a single extra reload, even if the first one fails. The server queues no events and skips the extra read during shutdown or after the last subscriber leaves.

A match while the first subscriber of a topic is still loading leads to one reload after that load, no matter how many matches there were. What the loader publishes during that load does not count.

### Pages that were away

A page that comes back to a stream without `replay` always loads it. With `replay`, the server stores a short notice in the buffer for each reload, not the rows. A page that has missed one loads the stream once instead of resuming. One that has missed nothing, or was there for the reload, resumes from the buffer.

When the last page of a `replay` topic has left a server, that server remembers the topic for up to ten minutes. On the first match it stores the notice and forgets the topic. It runs no loader. Open pages of other servers then load the stream too. Later matches need a subscriber on the server that publishes the trigger. Each server remembers up to 10,000 topics. A match that comes later, or while that server is down after a crash, is not in the buffer. Pages resume for up to 60 seconds after they were cut off, unless you raise [`resumeMaxCursorAgeMs`](connection-hooks.md#pause-and-resume-without-re-rehydrating). With `resumeMaxCursorAgeMs: 0` they always load in full.

With [`delta`](delta-sync.md), your `version`, `diff` or `fromSeq` decides what a page has missed, so let them see the change that the match tells about.

A reload cannot trigger itself, directly or through other reloads. A `refreshed` event never triggers invalidation.

Errors thrown by the loader during an `invalidateOn` reload route through the same `onError(err, ctx, topic)` observer as staleness-driven reloads.
