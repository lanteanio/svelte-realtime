<p align="center">
  <a href="https://svelte-realtime.dev">
    <img src="https://svelte-realtime.dev/svelte_orange.png" alt="svelte-realtime" width="240" />
  </a>
</p>

<h1 align="center">svelte-realtime</h1>

<p align="center">Call server functions from SvelteKit components and keep data in sync over WebSockets.</p>

<p align="center">
  <a href="https://svelte-realtime.dev">Docs</a> |
  <a href="https://svelte-realtime.dev/tutorial">Tutorial</a> |
  <a href="https://svelte-realtime-demo.lantean.io">Live demo</a>
</p>

## Quick start

```bash
npx svelte-realtime@0.6.0-next.93 my-app --template example
cd my-app
npm run dev
```

Open the URL Vite prints in two tabs. Click the counter in one and watch both update.

Already have a SvelteKit app? The [manual setup](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/manual-setup.md) replaces your adapter and adds typed calls and live stores.
For plain WebSockets, [the adapter alone](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/websocket.md#quick-start-websocket) is enough.
See [first run](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/first-run.md) for templates and authentication setup.

## What it looks like

```js
// src/live/counter.js
// realtime-allow-public
import { live } from 'svelte-realtime/server';

let count = 0;
export const counter = live.stream('count', () => count, { merge: 'set' });
export const increment = live((ctx) => {
  count++;
  ctx.publish('count', 'set', count);
  return count;
});
```

```svelte
<!-- src/routes/+page.svelte -->
<script>
  import { counter, increment } from '$live/counter';
</script>

<button onclick={() => increment()}>Count: {counter.current ?? '...'}</button>
```

Every connected visitor shares this public counter until the server restarts.

## What you get

**Server functions and streams**

- [Server functions](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/how-it-works.md) run on the server and look like async imports in your components.
- [Merge strategies](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/merge-strategies.md) update a list, a single value, a feed, presence or cursors.
- [Stream options](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/stream-options.md) control loading, filtering and delivery.
- [Dynamic topics](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/dynamic-topics.md) give each room or user a separate stream.
- [Topic registry](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/topic-registry.md) catches misspelled topic names at build time.
- [Schema validation](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/schema-validation.md) checks arguments before handlers run.
- [Channels](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/channels.md) deliver events without loading an initial value.
- [Stream hooks](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/stream-lifecycle.md) start and stop upstream work as people join and leave.
- [Derived streams](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/derived-streams.md) recompute values when their sources change.
- [Effects](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/effects.md) run server code when a topic changes.
- [Aggregates](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/aggregates.md) track totals and moving windows.
- [Gates](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/gates.md) activate streams on demand.
- [Pipes](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/pipes.md) transform the initial stream data.
- [Binary RPC](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/binary-rpc.md) sends bytes directly.
- [Streaming uploads](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/uploads.md) process large files in chunks.
- [Volatile RPC](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/volatile-rpc.md) sends frequent updates without waiting for replies.
- [Endpoint deprecation](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/deprecation.md) warns callers while an old function still works.
- [Schema evolution](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/schema-evolution.md) lets different client versions share a server.

**Svelte components**

- [Svelte 5 stores](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/stores.md) expose reactive values through `.current`.
- [SSR hydration](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/ssr-hydration.md) starts a stream with data from the server render.
- [SvelteKit transport](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/sveltekit-transport.md) preserves error details across page loads.
- [Combined stores](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/combine-stores.md) bring several streams into one view.
- [Pagination](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/pagination.md) loads older rows while new ones arrive.
- [Optimistic updates](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/optimistic-updates.md) show edits immediately and roll back failed calls.
- [Undo and redo](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/undo-redo.md) step through earlier states of a stream in one tab, including live events from others.
- [Loading and errors](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/error-handling.md) let you show progress without discarding the last result.
- [Connection state](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/connection-state.md) tells your UI when a connection drops.
- [Connection hooks](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/connection-hooks.md) handle session refresh and custom endpoints.
- [Reconnects](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/reconnection.md) restore subscriptions automatically.
- <a id="sequence-based-reconnect-with-deltafromseq"></a>[Delta sync and replay](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/delta-sync.md) catch up on missed updates.
- <a id="offline-queue"></a><a id="durable-persistence-survive-a-reload"></a>[Offline queues](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/offline-queue.md) save edits until the connection returns.
- [Tauri and Capacitor](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/native-apps.md) run your app in a webview.

**Collaboration and background work**

- [Rooms](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/rooms.md) group shared state and actions by room.
- [Multiplayer](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/multiplayer.md) adds presence, typing indicators, selections and locks.
- [Smoothed entities](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/smoothed-entities.md) keep movement responsive between server updates.
- [Shared documents](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/shared-documents.md) merge concurrent edits.
- [Signals](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/signals.md) send messages directly to a user.
- <a id="server-initiated-push"></a>[Server push](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/push.md) asks connected clients for a reply or sends a notification.
- [Room alarms](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/room-alarms.md) wake an empty room at a scheduled time.
- [Cron jobs](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/cron.md) publish updates on a schedule.
- [Feature flags](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/feature-flags.md) update running clients without a reload.
- [Inbound webhooks](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/webhooks.md) turn incoming requests into stream updates.
- [Outbound webhooks](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/outbound-webhooks.md) deliver events to other services.

**Access and privacy**

- <a id="per-module-auth"></a>[Module guards](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/module-auth.md) protect every function in a file.
- [Access control](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/access-control.md) checks who can call or subscribe.
- [Middleware](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/middleware.md) runs shared logic around requests.
- [Multi-tenancy](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/multi-tenancy.md) separates data by customer.
- [Revocation](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/revoke.md) disconnects a user or session.
- [Redaction](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/redaction.md) removes sensitive fields before delivery.
- [Right to erasure](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/right-to-erasure.md) clears a user's state and calls your storage adapters.

**Performance and reliability**

- [Batching](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/batching.md) combines calls or publishes in one step.
- [Request deduplication](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/request-deduplication.md) combines identical calls in the same tick.
- [Idempotency keys](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/idempotency.md) protect against duplicate writes on retry.
- [Locks](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/concurrency.md) serialize work on the same key.
- [Rate limits](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/rate-limiting.md) cap calls per identity.
- [Throttling and debouncing](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/throttle-debounce.md) limit how often you publish.
- [Broadcast jitter](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/broadcast-jitter.md) spreads subscriber work over time.
- [Load shedding](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/load-shedding.md) turns away low-priority work under pressure.
- [Circuit breakers](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/circuit-breaker.md) limit calls to a failing service.
- [Clustering](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/clustering.md) distributes connections across workers.
- [Redis](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/redis.md) relays updates across instances.
- [Postgres NOTIFY](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/postgres-notify.md) streams changes from the database.
- [Graceful shutdown](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/graceful-shutdown.md) drains work before a worker stops.

**Development and operations**

- [DevTools](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/devtools.md) shows live traffic and stream state.
- [Hot reload](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/hmr.md) loads server edits during development.
- [Testing](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/testing.md) runs handlers and subscriptions without a browser.
- [Benchmarks](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/benchmarks.md) measure dispatch and merge costs.
- [Custom messages](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/custom-messages.md) share the connection with other protocols.
- [Prometheus metrics](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/metrics.md) track latency, failures and queue depth.
- [Server introspection](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/introspection.md) shows what a worker is doing.
- [Production assertions](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/production-assertions.md) report invariant violations.
- [Request tracing](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/request-correlation.md) connects calls with their logs.
- [Error reporting](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/error-reporting.md) routes failures to your monitoring service.
- [Failure modes](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/failure-modes.md) explain what happens during outages.
- [Capacity](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/capacity.md) explains how much state a worker keeps.
- [Production limits](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/production-limits.md) cover payloads, buffers and queues.

**Reference** | [Server](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/server-api.md) | [Client](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/client-api.md) | [Vite](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/vite.md) | [Imports](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/package-exports.md) | [Errors](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/errors.md)

**Running it in production** | [Translation](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/translating.md) | [Privacy](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/privacy-integration.md) | [Operations](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/operations/v1/README.md) | [Capacity planning](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/capacity/v1/README.md)

<a id="version-compatibility"></a>

## Requirements

The starter uses Svelte 5 and needs Node 22.17+ on 22.x or Node 24+.
On Linux the native server needs glibc 2.38 or newer.
The client works in current Chromium, Firefox and WebKit browsers.
Check [supported versions and adapters](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/compatibility.md) for Svelte 4 and 5 or SvelteKit 2 and 3.

## Upgrading

Read the [0.6 upgrade guide](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/0.6-upgrade.md), [earlier migrations](MIGRATION.md) and [changelog](CHANGELOG.md).

## Contributing and security

[Set up a local checkout](https://github.com/lanteanio/svelte-realtime/blob/dev/CONTRIBUTING.md) or [report a vulnerability privately](https://github.com/lanteanio/svelte-realtime/blob/dev/SECURITY.md).

## Related packages

- [svelte-adapter-uws](https://github.com/lanteanio/svelte-adapter-uws) runs the uWebSockets.js HTTP and WebSocket server.
- [svelte-adapter-ws](https://github.com/lanteanio/svelte-adapter-ws) runs the pure-JavaScript Node.js (`ws`) HTTP and WebSocket server. Early version, not recommended before its 0.6.0.
- [svelte-adapter-bunserve](https://github.com/lanteanio/svelte-adapter-bunserve) runs the native `Bun.serve()` HTTP and WebSocket server. Early version, not recommended before its 0.6.0.
- [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) adds Redis, PostgreSQL and monitoring integrations.

## License

[MIT](LICENSE)
