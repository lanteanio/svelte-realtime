# Graceful shutdown

Export `shutdown` from `realtime()` to drain work, even if you have no custom teardown handlers. This example releases a [Redis leader lease](redis.md).

When the adapter receives `SIGTERM`, it calls the hook before closing the listen socket and flushing WebSockets.

**Start the server with `node build`, not with `npm start`.** npm gives the signal to the shell that runs the script, and in many container images that shell ends without telling the server. Connections are then cut and the steps below do not finish. Whatever stops the server also has to wait for `SHUTDOWN_DELAY_MS` plus `SHUTDOWN_TIMEOUT`, by default 0 and 30 seconds. `docker stop` kills after 10 seconds and PM2 after 1.6, so use `docker stop -t 35` or `pm2 start build/index.js --kill-timeout 35000`. [Start and stop](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/deployment.md#start-and-stop) in the adapter's guide has the rest.

1. New RPC, SSR, upload and cron work is refused with `UNAVAILABLE`.
2. In-flight work gets time to settle.
3. Values held by `ctx.publishThrottled` and `ctx.publishDebounced` are sent.
4. [Effects](effects.md) and [outbound webhooks](outbound-webhooks.md) get the rest of that time to finish.
5. Loaded [shared documents](shared-documents.md#persistence-and-sync) are saved. A write that fails or waits for another worker is repeated for up to 10 seconds.
6. The [cluster erasure](erasure-jobs.md#cluster-erasure) slot of this worker is given back.
7. Your `onShutdown` callbacks run in order.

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

The count covers RPC, SSR, upload, cron, alarm and erasure handlers, and live modules that [events are waiting for](effects.md#effects). It also covers answers that [wait for a slow connection](batching.md#receiving-answers) and the calls described below. A timeout neither cancels work nor confirms its effects.

- Clients may receive no result. Draining does not persist requests or upload buffers.
- Persisted cron jobs and alarms follow their retry policies. Retry erasure until confirmed.
- Your application owns cancellation, idempotency, durable storage and cleanup.

## Work that handlers leave behind

The stop waits for calls of `live.effect` and `live.webhooks.outbound` that are running or waiting when the handlers have finished, and for calls that these cause by publishing. It also waits for the replay buffer to answer their publishes to `replay: true` topics. An effect that waits for its `debounce` starts at once. So does a debounced derived stream or aggregate that is `leaderOnly` or has a watcher on this server; the others are computed by every server with viewers anyway.

All of this shares `drainMs` with the handlers. A call past its `timeoutMs` is not waited for. If calls are left at the end, `remaining` counts them and one [`shutdown.work.unfinished`](errors.md#operational-events) event per effect, webhook or derived stream gives its path and the number. Writes that a replay buffer has not answered share one event.

Events that other servers send meanwhile start their effects as usual, but the stop does not wait for those. A `leaderOnly` effect of such an event can be cut off, and no other server runs it.

The stop does not wait for effects that an `onShutdown` callback starts by publishing. Do such work in the callback itself. If the live modules have not loaded by then, the event waits for them for the rest of `drainMs`, and [`reactive.early-events.dropped`](errors.md#diagnostic-reactive.early-events.dropped) reports it when they take longer.

With `drainMs: 0` the held values are still sent, but nothing is waited for. A crash loses all of this work. Use a durable task for work that must not be lost.

## Set a time budget

`onShutdown(handler, { drainMs })` returns an unregister function. A handler that throws is logged and the others continue. Keep `drainMs` (default 5,000 ms) well below the adapter's hard `SHUTDOWN_TIMEOUT` (default 30 seconds).

## Shutdown in two steps

`shutdown({ platform })` drains, then tears down: it releases the cluster bus and the erasure slot and runs your `onShutdown` callbacks. WebSocket close hooks that run later find the bus already gone. A custom server or an adapter that wants them to run first can split the call:

1. `shutdown({ platform, deferDispose: true })` refuses new work, waits for in-flight work, saves shared documents and resolves with the drain result. The bus stays up and no `onShutdown` callback has run.
2. Close the WebSockets and finish the open HTTP requests.
3. `dispose({ platform })` sends the values that close hooks passed to `ctx.publishThrottled` or `ctx.publishDebounced`, releases the bus and the slot, runs the `onShutdown` callbacks and resolves with the same drain result.

Nothing waits for effects that close hooks start in step 2.

Export `dispose` next to `shutdown` only when your adapter documents that it calls it. With every other adapter `shutdown` alone does the whole job. A second `dispose`, or one after a plain `shutdown({ platform })`, does nothing and returns the recorded result. If you wrap `shutdown`, pass its context through unchanged so `deferDispose` arrives.

## Development reloads

Vite calls the exported hook when it retires a hooks instance. Compose per-instance cleanup with that instance's `realtime().shutdown`. This keeps a replacement module from registering callbacks in the retiring drain.

With the Realtime Vite plugin and `svelte-adapter-uws` version
`0.6.0-next.99` or later, or with another adapter that tracks development
reloads such as `svelte-adapter-ws`, each evaluation of the hooks module owns its
`onShutdown` callbacks. If an edit fails or another save supersedes it,
those callbacks may wait until a later drain or server close.

Older adapters can only make a best effort to order callbacks. Put cleanup
for each instance's resources in that instance's exported `shutdown`.
