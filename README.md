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

Already have a SvelteKit app? Follow the [manual setup](docs/manual-setup.md).
See [first run](docs/first-run.md) for templates and authentication setup.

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

- [Server functions](docs/how-it-works.md) run on the server and look like async imports in your components.
- [Merge strategies](docs/merge-strategies.md) update a list, a single value, a feed, presence or cursors.
- [Stream options](docs/stream-options.md) control loading, filtering and delivery.
- [Dynamic topics](docs/dynamic-topics.md) give each room or user a separate stream.
- [Topic registry](docs/topic-registry.md) catches misspelled topic names at build time.
- [Schema validation](docs/schema-validation.md) checks arguments before handlers run.
- [Channels](docs/channels.md) deliver events without loading an initial value.
- [Stream hooks](docs/stream-lifecycle.md) start and stop upstream work as people join and leave.
- [Derived streams](docs/derived-streams.md) recompute values when their sources change.
- [Effects](docs/effects.md) run server code when a topic changes.
- [Aggregates](docs/aggregates.md) track totals and moving windows.
- [Gates](docs/gates.md) activate streams on demand.
- [Pipes](docs/pipes.md) transform the initial stream data.
- [Binary RPC](docs/binary-rpc.md) sends bytes directly.
- [Streaming uploads](docs/uploads.md) process large files in chunks.
- [Volatile RPC](docs/volatile-rpc.md) sends frequent updates without waiting for replies.
- [Endpoint deprecation](docs/deprecation.md) warns callers while an old function still works.
- [Schema evolution](docs/schema-evolution.md) lets different client versions share a server.

**Svelte components**

- [Svelte 5 stores](docs/stores.md) expose reactive values through `.current`.
- [SSR hydration](docs/ssr-hydration.md) starts a stream with data from the server render.
- [SvelteKit transport](docs/sveltekit-transport.md) preserves error details across page loads.
- [Combined stores](docs/combine-stores.md) bring several streams into one view.
- [Pagination](docs/pagination.md) loads older rows while new ones arrive.
- [Optimistic updates](docs/optimistic-updates.md) show edits immediately and roll back failed calls.
- [Undo and redo](docs/undo-redo.md) keep a history of local changes.
- [Loading and errors](docs/error-handling.md) let you show progress without discarding the last result.
- [Connection state](docs/connection-state.md) tells your UI when a connection drops.
- [Connection hooks](docs/connection-hooks.md) handle session refresh and custom endpoints.
- [Reconnects](docs/reconnection.md) restore subscriptions automatically.
- <a id="sequence-based-reconnect-with-deltafromseq"></a>[Delta sync and replay](docs/delta-sync.md) catch up on missed updates.
- <a id="offline-queue"></a><a id="durable-persistence-survive-a-reload"></a>[Offline queues](docs/offline-queue.md) save edits until the connection returns.
- [Tauri and Capacitor](docs/native-apps.md) run your app in a webview.

**Collaboration and background work**

- [Rooms](docs/rooms.md) group shared state and actions by room.
- [Multiplayer](docs/multiplayer.md) adds presence, typing indicators, selections and locks.
- [Smoothed entities](docs/smoothed-entities.md) keep movement responsive between server updates.
- [Shared documents](docs/shared-documents.md) merge concurrent edits.
- [Signals](docs/signals.md) send messages directly to a user.
- <a id="server-initiated-push"></a>[Server push](docs/push.md) asks connected clients for a reply or sends a notification.
- [Room alarms](docs/room-alarms.md) wake an empty room at a scheduled time.
- [Cron jobs](docs/cron.md) publish updates on a schedule.
- [Feature flags](docs/feature-flags.md) update running clients without a reload.
- [Inbound webhooks](docs/webhooks.md) turn incoming requests into stream updates.
- [Outbound webhooks](docs/outbound-webhooks.md) deliver events to other services.

**Access and privacy**

- <a id="per-module-auth"></a>[Module guards](docs/module-auth.md) protect every function in a file.
- [Access control](docs/access-control.md) checks who can call or subscribe.
- [Middleware](docs/middleware.md) runs shared logic around requests.
- [Multi-tenancy](docs/multi-tenancy.md) separates data by customer.
- [Revocation](docs/revoke.md) disconnects a user or session.
- [Redaction](docs/redaction.md) removes sensitive fields before delivery.
- [Right to erasure](docs/right-to-erasure.md) clears a user's state and calls your storage adapters.

**Performance and reliability**

- [Batching](docs/batching.md) combines calls or publishes in one step.
- [Request deduplication](docs/request-deduplication.md) combines identical calls in the same tick.
- [Idempotency keys](docs/idempotency.md) protect against duplicate writes on retry.
- [Locks](docs/concurrency.md) serialize work on the same key.
- [Rate limits](docs/rate-limiting.md) cap calls per identity.
- [Throttling and debouncing](docs/throttle-debounce.md) limit how often you publish.
- [Broadcast jitter](docs/broadcast-jitter.md) spreads subscriber work over time.
- [Load shedding](docs/load-shedding.md) turns away low-priority work under pressure.
- [Circuit breakers](docs/circuit-breaker.md) limit calls to a failing service.
- [Clustering](docs/clustering.md) distributes connections across workers.
- [Redis](docs/redis.md) relays updates across instances.
- [Postgres NOTIFY](docs/postgres-notify.md) streams changes from the database.
- [Graceful shutdown](docs/graceful-shutdown.md) drains work before a worker stops.

**Development and operations**

- [DevTools](docs/devtools.md) shows live traffic and stream state.
- [Hot reload](docs/hmr.md) loads server edits during development.
- [Testing](docs/testing.md) runs handlers and subscriptions without a browser.
- [Benchmarks](docs/benchmarks.md) measure dispatch and merge costs.
- [Custom messages](docs/custom-messages.md) share the connection with other protocols.
- [Prometheus metrics](docs/metrics.md) track latency, failures and queue depth.
- [Server introspection](docs/introspection.md) shows what a worker is doing.
- [Production assertions](docs/production-assertions.md) report invariant violations.
- [Request tracing](docs/request-correlation.md) connects calls with their logs.
- [Error reporting](docs/error-reporting.md) routes failures to your monitoring service.
- [Failure modes](docs/failure-modes.md) explain what happens during outages.
- [Capacity](docs/capacity.md) explains how much state a worker keeps.
- [Production limits](docs/production-limits.md) cover payloads, buffers and queues.

**Reference** | [Server](docs/server-api.md) | [Client](docs/client-api.md) | [Vite](docs/vite.md) | [Imports](docs/package-exports.md) | [Errors](docs/errors.md)

**Running it in production** | [Translation](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/translating.md) | [Privacy](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/privacy-integration.md) | [Operations](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/operations/v1/README.md) | [Capacity planning](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/capacity/v1/README.md)

<a id="version-compatibility"></a>

## Requirements

The starter uses Svelte 5 and needs Node 22.17+ on 22.x or Node 24+.
On Linux the native server needs glibc 2.38 or newer.
The client works in current Chromium, Firefox and WebKit browsers.
Check [supported versions and adapters](docs/compatibility.md) for Svelte 4 and 5 or SvelteKit 2 and 3.

## Upgrading

Read the [0.6 upgrade guide](docs/0.6-upgrade.md), [earlier migrations](MIGRATION.md) and [changelog](CHANGELOG.md).

## Contributing and security

[Set up a local checkout](https://github.com/lanteanio/svelte-realtime/blob/dev/CONTRIBUTING.md) or [report a vulnerability privately](https://github.com/lanteanio/svelte-realtime/blob/dev/SECURITY.md).

## Related packages

- [svelte-adapter-uws](https://github.com/lanteanio/svelte-adapter-uws) runs the uWebSockets.js HTTP and WebSocket server.
- [svelte-adapter-ws](https://github.com/lanteanio/svelte-adapter-ws) runs the pure-JavaScript Node.js (`ws`) HTTP and WebSocket server.
- [svelte-adapter-bunserve](https://github.com/lanteanio/svelte-adapter-bunserve) runs the native `Bun.serve()` HTTP and WebSocket server.
- [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) adds Redis, PostgreSQL and monitoring integrations.

## License

[MIT](LICENSE)
