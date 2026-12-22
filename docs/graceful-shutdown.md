# Graceful shutdown

Export `shutdown` from `realtime()` to drain work, even if you have no custom teardown handlers. This example releases a [Redis leader lease](redis.md).

When the adapter receives `SIGTERM`, it calls the hook before closing the listen socket and flushing WebSockets.

1. New RPC, SSR, upload and cron work is refused with `UNAVAILABLE`.
2. In-flight work gets time to settle.
3. Your `onShutdown` callbacks run in order.

```js
// src/hooks.ws.js
import { realtime, onShutdown } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime({
  bus, leader: leader.isLeader
});

onShutdown(async () => {
  await leader.stop();        // release the lease so a sibling takes over fast
}, { drainMs: 3000 });         // wait up to 3s for in-flight work before teardown
```

## Check the drain result

`shutdown` resolves with `{ drained, timedOut, remaining, elapsedMs }`. Each teardown handler receives this immutable result as `ctx.drain`. Before teardown, the hook emits `shutdown.drain.completed` or `shutdown.drain.timed-out`.

The count covers RPC, SSR, upload, cron, alarm and erasure handlers. A timeout neither cancels work nor confirms its effects.

- Clients may receive no result. Draining does not persist requests or upload buffers.
- Persisted cron jobs and alarms follow their retry policies. Retry erasure until confirmed.
- Your application owns cancellation, idempotency, durable storage and cleanup.

## Set a time budget

`onShutdown(handler, { drainMs })` returns an unregister function. A handler that throws is logged and the others continue. Keep `drainMs` (default 5,000 ms) well below the adapter's hard `SHUTDOWN_TIMEOUT` (default 30 seconds).

## Development reloads

Vite calls the exported hook when it retires a hooks instance. Compose per-instance cleanup with that instance's `realtime().shutdown`. This keeps a replacement module from registering callbacks in the retiring drain.

With the Realtime Vite plugin and `svelte-adapter-uws` version
`0.6.0-next.99` or later, or with another adapter that tracks development
reloads such as `svelte-adapter-ws`, each evaluation of the hooks module owns its
`onShutdown` callbacks. If an edit fails or another save supersedes it,
those callbacks may wait until a later drain or server close.

Older adapters can only make a best effort to order callbacks. Put cleanup
for each instance's resources in that instance's exported `shutdown`.
