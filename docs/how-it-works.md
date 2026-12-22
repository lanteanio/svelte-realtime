# How it works

```
You write:     src/live/chat.js       (server functions)
You import:    $live/chat             (auto-generated client stubs)

live()         -> RPC call over WebSocket (async function)
live.stream()  -> Svelte store with initial data + live updates
```

The Realtime Vite plugin resolves `$live/chat` in both SvelteKit versions.
For files in `src/lib`, these examples use the SvelteKit 3 starter's
`#lib/*` mapping. Include the extension with either starter.

| Starter | Error helper | Component |
| --- | --- | --- |
| SvelteKit 3 (used in these examples) | `#lib/error-text.js` | `#lib/StreamView.svelte` |
| SvelteKit 2 | `$lib/error-text.js` | `$lib/StreamView.svelte` |

## Server function context

Each server function receives a `ctx` object.

| Field | Description |
|---|---|
| `ctx.user` | Your `upgrade()` data, with adapter-injected properties such as `__subscriptions` and `remoteAddress` that the adapter strips before broadcasting to other clients |
| `ctx.ws` | The raw WebSocket connection |
| `ctx.platform` | The adapter platform API, scoped so `platform.requestId` matches this operation |
| `ctx.publish` | Sends an event to a topic in the caller's tenant scope. See the delivery rules below. |
| `ctx.cursor` | Cursor from a `loadMore()` call, or `null` |
| `ctx.connectionId` | Stable WebSocket connection id (`undefined` for direct HTTP/SSR work) |
| `ctx.requestId` | Per-operation correlation id; a bounded RPC envelope id on WebSocket or the per-request adapter id for HTTP/SSR |
| `ctx.abortSignal` | An `AbortSignal` you can pass to `fetch` or a database driver. See [RPC admission](rpc-admission.md). |
| `ctx.publishThrottled` | Sends at most one value per `ms` milliseconds and key: the first immediately, then the latest at the end of each interval. Deprecated alias `ctx.throttle`. |
| `ctx.publishDebounced` | Sends the latest value after `ms` milliseconds of silence. Deprecated alias `ctx.debounce`. |
| `ctx.signal` | Sends a point-to-point message with `(userId, event, data)`. In [upload handlers](uploads.md), the legacy `ctx.signal` is a deprecated cancellation alias. Use `ctx.abortSignal` there. |
| `ctx.batch` | `ctx.batch(messages)` publishes a list of messages. |
| `ctx.publishBatched` | `ctx.publishBatched(messages, { compress: true })` requests native wire batching. |

A pending call's `ctx.abortSignal` fires when the connection closes or
within 250 ms after its time budget expires. Both ends use the function's
`timeout` or the default 30 seconds. Once the call settles, the signal
can't fire.

## Publishing events

`ctx.publish` checks the topic and event names during the call. Invalid
names raise `INVALID_TOPIC` or `INVALID_EVENT`. Topics starting with `__`
are reserved. Use `ctx.platform.publish()` directly for system channels.
After the call, a delivery failure doesn't interrupt sibling events.

Both `ctx.batch` and `ctx.publishBatched` accept arrays and other iterables
of messages with logical topic names. A non-iterable raises `TypeError`.
Like `ctx.publish`, both methods apply tenant scope and honor `replay`,
`transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`,
`coalesceBy` and the development warning for silent topics.

`ctx.publishThrottled` and `ctx.publishDebounced` both take
`(topic, event, data, ms)`. They apply tenant scope, then `transform` and
`piiRedact`, and send without sequence numbers (`{ seq: false }`).
They bypass `replay`, `coalesceBy`, `invalidateOn` and `staleAfterMs`,
so avoid these two helpers for streams with `replay: true`.

For stable runtime IDs, exact emitted prefixes, causes, and recovery guidance, see the generated [runtime error reference](errors.md).

A publish checks its topic and event name inside the call, and an invalid topic is reported before an invalid event. Realtime remembers up to 2,048 accepted names of at most 256 UTF-16 code units, so a repeated name is not checked character by character again.

## Identify a player

For per-player state, import `getIdentityKey` from `svelte-realtime/server`. `getIdentityKey(ctx)` works in guards, stream filters and RPC handlers, and `getIdentityKey(ws)` works synchronously in a close hook. Both return the opaque key `live.smooth()` uses for the entity. A missing or primitive argument throws a `TypeError`.

- Signed-in connections share a key from the normalized upgrade ID (`id`, `user_id` or `userId`), with reserved names escaped.
- A guest key lasts for its socket's lifetime.
- Anonymous calls without a socket share the key `anon`. Pass a user when those calls need distinct identities.

Include the tenant in application maps shared across tenants and use guards to authorize access.
