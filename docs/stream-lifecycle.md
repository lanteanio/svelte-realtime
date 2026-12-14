# Stream lifecycle hooks

Use `onSubscribe` and `onUnsubscribe` in stream options to run logic when clients join or leave a stream.
<!-- doc-code: ambient names="live" -->
```js
export const presence = live.stream('room:lobby', async (ctx) => {
  return db.presence.list('lobby');
}, {
  merge: 'presence',
  onSubscribe(ctx, topic) {
    ctx.publish(topic, 'join', { key: ctx.user.id, name: ctx.user.name });
  },
  onUnsubscribe(ctx, topic, remainingSubscribers) {
    ctx.publish(topic, 'leave', { key: ctx.user.id });
    if (remainingSubscribers === 0) stopUpstreamFeed(topic);
  }
});
```

`onSubscribe` fires after `ws.subscribe(topic)` and the initial data fetch. `onUnsubscribe` fires in real time when a client unsubscribes from a topic, and also when the WebSocket closes for any remaining topics. Export both hooks from your `hooks.ws.js`:

```js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
```

`onUnsubscribe` fires for both static and dynamic topics. For dynamic topics, the server tracks which stream produced each subscription and fires the correct hook. The `unsubscribe` hook fires as soon as the client drops a topic; `close` only fires for topics still active at disconnect time. There is no double-firing.

`live.aggregate` and `live.derived` accept the same hooks, including per-window aggregate outputs. Their `onSubscribe` runs after the initial snapshot or replay succeeds. Authorization probes and failed loads do not announce an observer. The subscribe reply and any pending release wait for this hook, so keep its work bounded.

A rejected observer hook emits `stream.observer.failed`. The subscription keeps its outcome and the hook is not retried.

Each logical attachment gets its own release, including a successful entry rolled back when the registry changes before the whole batch completes. `remainingSubscribers` counts other sockets on this worker. Track repeated attachments on the same socket separately. For demand-driven work, maintain an expiring lease per worker and resolved topic while any local attachment remains. This includes observers on nonleader replicas.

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

The third argument `remainingSubscribers` counts OTHER WebSockets still holding a realtime-stream subscription to the topic after the current one drops. Use it to tear down upstream feeds (CDC connections, polling loops, external pub/sub follows) when the count reaches zero. Existing 2-argument `(ctx, topic) => ...` handlers continue to work; the third arg is silently ignored.

## Staleness watchdog and per-stream `onError`

Streams whose underlying source can quietly stop emitting (CDC drops, polling stalls, upstream cache evicts the key) declare `staleAfterMs` to arm a per-topic watchdog. Every `ctx.publish` to the topic resets the timer; if no events arrive for the configured duration, the realtime layer re-runs the loader and broadcasts the result as a `refreshed` event. The client merges `refreshed` as a full-state replacement across every merge strategy.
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

Watchdog state is per-topic. Multiple subscribers share one timer; the timer arms on the first subscribe and clears when the last subscriber leaves.

The reload runs once under one current subscriber's `ctx` and `args` (skipping subscribers refused with `UNAUTHENTICATED` or `FORBIDDEN` to try the next binding; `onError` fires only on non-auth errors or if every binding is refused) and broadcasts `refreshed` to every subscriber of the topic.

Because the broadcast is shared, `staleAfterMs` and `invalidateOn` require topic-identical loader output: scope the topic per viewer (for example `(ctx) => 'inbox:' + ctx.user.id`) for viewer-specific data, and do not combine them with per-subscriber pipe transforms such as `pipe.filter` (refused at declaration; a dev heuristic also warns on direct `ctx.user`/`ctx.ws` reads).

`onError(err, ctx, topic)` is observer-only. It fires on loader throws across three paths - the initial subscribe, the staleness-driven reload, and the `.load()` SSR path. Errors thrown inside `onError` are silently swallowed so a buggy logger never breaks the original error path. Apps that want a topic-scoped degraded signal can publish a system event from inside the handler:

```js
onError: (err, ctx, topic) => {
  ctx.publish(`__system:${topic}`, 'degraded', { reason: err.message });
}
```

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

The reload reuses the staleness machinery: it runs under a current subscriber's `ctx` + args (skipping subscribers refused with `UNAUTHENTICATED` or `FORBIDDEN`), applies any configured init `transform`, and publishes a `refreshed` event to the stream's own topic. The client merges `refreshed` as a full-state replacement.

Each publication counts once per stream and topic, even when it matches several patterns. Matches during a reload trigger one more read after it finishes, even if it failed. No events are queued. The extra read is skipped during shutdown or after the last subscriber leaves. A reload cannot trigger itself through its own publications or a chain of reloads. The `refreshed` events themselves never trigger invalidation.

Errors thrown by the loader during an `invalidateOn` reload route through the same `onError(err, ctx, topic)` observer as staleness-driven reloads.
