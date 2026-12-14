# How it works

```
You write:     src/live/chat.js       (server functions)
You import:    $live/chat             (auto-generated client stubs)

live()         -> RPC call over WebSocket (async function)
live.stream()  -> Svelte store with initial data + live updates
```

The examples use the SvelteKit 3 starter's `#lib/*` mapping for files in `src/lib`. Include the file extension, as in `#lib/error-text.js` or `#lib/StreamView.svelte`. In a SvelteKit 2 project, use `$lib/error-text.js` or `$lib/StreamView.svelte` instead. Keep `$live/chat` unchanged on both versions. The Realtime Vite plugin resolves it.

The `ctx` object passed to every server function contains:

| Field | Description |
|---|---|
| `ctx.user` | Your `upgrade()` data, with adapter-injected properties such as `__subscriptions` and `remoteAddress` that the adapter strips before broadcasting to other clients |
| `ctx.ws` | The raw WebSocket connection |
| `ctx.platform` | The adapter platform API, scoped so `platform.requestId` matches this operation |
| `ctx.publish` | Publish an event in tenant scope, honoring every stream declaration (`replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`, and the dev silent-topic watchdog). Validates topic and event names inside the call (`INVALID_TOPIC` / `INVALID_EVENT`), rejects `__`-prefixed topics (use `ctx.platform.publish()` directly for system channels), and contains post-call delivery failures without interrupting sibling events |
| `ctx.cursor` | Cursor from a `loadMore()` call, or `null` |
| `ctx.connectionId` | Stable WebSocket connection id (`undefined` for direct HTTP/SSR work) |
| `ctx.requestId` | Per-operation correlation id; a bounded RPC envelope id on WebSocket or the per-request adapter id for HTTP/SSR |
| `ctx.abortSignal` | This call's `AbortSignal`: fires within 250 ms after its budget (the function's `timeout`, else 30 s, on both ends) or when its connection closes, never after the call settled; pass it to `fetch` or a database driver. See [RPC admission](rpc-admission.md) |
| `ctx.publishThrottled` | `(topic, event, data, ms)` (deprecated alias `ctx.throttle`) - send the first value immediately and the last pending value after `ms` milliseconds. Delivery is unsequenced (`{ seq: false }`), applies tenant scoping, `transform` then `piiRedact` and bypasses `replay`, `coalesceBy`, `invalidateOn`, and `staleAfterMs` (do not feed `replay: true` streams through it) |
| `ctx.publishDebounced` | `(topic, event, data, ms)` (deprecated alias `ctx.debounce`) - send after `ms` milliseconds of silence. Delivery is unsequenced (`{ seq: false }`), applies tenant scoping, `transform` then `piiRedact` and bypasses `replay`, `coalesceBy`, `invalidateOn`, and `staleAfterMs` (do not feed `replay: true` streams through it) |
| `ctx.signal` | `(userId, event, data)` - point-to-point message (upload handlers use `ctx.abortSignal` for cancellation; their legacy `ctx.signal` is a deprecated cancellation alias - see [Streaming uploads](uploads.md)) |
| `ctx.batch` / `ctx.publishBatched` | `ctx.batch(messages)` publishes a list; `ctx.publishBatched(messages, { compress: true })` requests native wire batching. Both accept arrays/iterables of logical topics in tenant scope, honor all stream declarations (`replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`), and refuse non-iterables with `TypeError`. |

For stable runtime IDs, exact emitted prefixes, causes, and recovery guidance, see the generated [runtime error reference](errors.md).

## Identify a player

For per-player state, import `getIdentityKey` from `svelte-realtime/server`. `getIdentityKey(ctx)` works in guards, stream filters and RPC handlers, and `getIdentityKey(ws)` works synchronously in a close hook. Both return the opaque key `live.smooth()` uses for the entity. A missing or primitive argument throws a `TypeError`.

- Signed-in connections share a key from the normalized upgrade ID (`id`, `user_id` or `userId`), with reserved names escaped.
- A guest key lasts for its socket's lifetime.
- Anonymous calls without a socket share the key `anon`. Pass a user when those calls need distinct identities.

Include the tenant in application maps shared across tenants and use guards to authorize access.
