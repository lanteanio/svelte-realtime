# Server API reference

Import from `svelte-realtime/server`.

| Export | Description |
|---|---|
| `live(fn)` | Mark a function as RPC-callable |
| `live.stream(topic, initFn, options?)` | Create a reactive stream |
| `live.channel(topic, options?)` | Create an ephemeral pub/sub channel |
| `live.binary(fn, options?)` | Mark a function as a binary RPC handler (`maxSize` limits payload, default 10MB; a frame above the adapter's `maxPayloadLength`, 1 MiB by default, [closes the connection](binary-rpc.md) first) |
| `live.upload(fn, options?)` | Streaming upload handler (chunked, abortable async-iterable; `maxSize` 100MB, `maxConcurrentPerSession` 4, `maxBufferedChunks` 64) |
| `live.validated(schema, fn)` | RPC with [Standard Schema](https://standardschema.dev/) input validation (Zod, ArkType, Valibot, etc.) |
| `live.deprecate(fn, options?)` | Mark a live function deprecated; the client dev-warns once per path with the optional `message` / `since` / `use` / `removeBy` |
| `live.cron(schedule, topic, fn)` | Server-side scheduled function |
| `live.flag(topic, initialValue?, options?)` | Feature flag exposed as a readable stream with a server-side `.set(value)` |
| `live.derived(sources, fn, options?)` | Server-side computed stream (static or dynamic sources) |
| `live.effect(sources, fn, options?)` | Server-side reactive side effect |
| `live.aggregate(source, reducers, options)` | Real-time incremental aggregation |
| `live.room(config)` | Collaborative room (data + presence + cursors + actions) |
| `live.multiplayer(config)` | [Multiplayer rooms](multiplayer.md) with a roster, cursors (`move` and `reportViewport`), typing, selections, advisory locks, reactions, connection status and `identify(key)` |
| `live.webhook(topic, config)` | HTTP webhook-to-stream bridge |
| `live.gate(predicate, fn)` | Conditional stream activation |
| `live.rateLimit(config, fn)` | Per-function sliding window rate limiter |
| `live.rateLimits(config)` | Registry-level rate limits with `default` / `overrides` / `exempt`, and the size of the limiter table with `maxBuckets` / `overflow` |
| `live.middleware(fn)` | [Global middleware](middleware.md) (runs before guards). Call it in `src/hooks.ws.js` |
| `live.access.*` | Subscribe-time access control helpers |
| `guard(...fns)` | Per-module auth middleware |
| `LiveError(code, message?)` | Typed error sent to the client. Pass a string identifier such as `NOT_FOUND` first and the human-readable message second. |
| `handleRpc(ws, data, platform, options?)` | Low-level RPC handler |
| `message` | Ready-made message hook (auto bus-wraps when `setBus` is wired) |
| `createMessage(options?)` | Custom message hook factory (auto bus-wraps when `setBus` is wired, with or without `options.platform`) |
| `realtime(config?)` | One-call setup returning `{ open, close, message, unsubscribe, init, shutdown, dispose, upgrade? }` - wires bus + leader + platform from a single declaration of cluster intent |
| `onShutdown(handler, { drainMs }?)` | Register a teardown handler run on graceful shutdown after in-flight work drains; returns an unregister fn (re-export `shutdown` from `realtime()` for it to fire) |
| `setBus(bus)` | Configure the process-wide bus consulted by every framework publish surface (alias for `configureCron({ bus })`) |
| `getBus()` | Read the process-wide bus, or `null` |
| `getPlatform()` | Read the framework-owned composed platform after `init` has captured it |
| `publish(topic, event, data, options?)` | Top-level publish helper (routes through the composed platform; relays via bus when wired) |
| `pipe(stream, ...transforms)` | Composable stream transforms |
| `getIdentityKey(ctx)` / `getIdentityKey(ws)` | Read the smooth entity key for a connection |
| `close` | Ready-made close hook (fires onUnsubscribe for remaining topics) |
| `unsubscribe` | Ready-made unsubscribe hook (fires onUnsubscribe in real time) |
| `setCronPlatform(platform)` | Capture platform for cron jobs (call from `init({ platform })` and await the result) |
| `configureCron({ leader, bus })` | Cluster-mode leader gate for cron (default: every worker fires); `bus` also wires the process-wide bus |
| `onError(handler)` | Global error handler for cron, effects, derived, and smooth tick callbacks |
| `onCronError(handler)` | Deprecated alias for `onError` |
| `enableSignals(ws)` | Enable point-to-point signal delivery |
| `_activateDerived(platform)` | Enable derived stream listeners |
| `live.metrics(registry)` | Opt-in Prometheus metrics |
| `live.breaker(options, fn)` | Circuit breaker wrapper |

On the client, `room(...)` joins the multiplayer room and can follow a getter for its arguments. The view assigns colors, removes duplicates and exposes `others`, `cursors` and `me`. Use `watch(...)` for the same view without joining.
