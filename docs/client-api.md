# Client API reference

Import from `svelte-realtime/client`.

| Export | Description |
|---|---|
| `RpcError` | Typed error with `code` field |
| `UploadHandle<T>` | Type for `live.upload` client handles (thenable + events + cancel) |
| `batch(fn, options?)` | Group RPC calls into one WebSocket frame (or send bare frame when only one call was collected) |
| `configure(config)` | Connection hooks, offline queue, upload frame size, `volatileBackpressureBytes` |
| `combine(...stores, fn)` | Multi-store composition |
| `onSignal(userId, callback)` | Listen for point-to-point signals |
| `onDerived` | Last raw event of a topic computed from a store (the adapter's, on the bound connection). It receives only topics the server has already subscribed this connection to, for example through an open stream. Any other topic is denied with `FORBIDDEN`. For a changing room use a [dynamic stream](dynamic-topics.md). |
| `simulateOffline()` / `resumeOnline()` | Pause the connection as a dropped network would, and reconnect it ([Simulating offline](offline-queue.md#simulating-offline)) |

**Stream store methods** (on `$live/` stream imports):

| Method/Property | Description |
|---|---|
| `error` | `CurrentReadable<RpcError \| null>` - current error, or `null` when healthy |
| `status` | `CurrentReadable<'loading' \| 'connected' \| 'reconnecting' \| 'error'>` - connection status |
| `optimistic(event, data)` | Apply instant UI update, returns rollback function |
| `hydrate(initialData)` | Pre-populate with SSR data |
| `loadMore(...extraArgs)` | Load next page (cursor-based) |
| `hasMore` | Whether more pages are available |
| `cursor` | Retained opaque server cursor for the next page, or `null` |
| `enableHistory(maxSize?)` | Start tracking for undo/redo |
| `undo()` / `redo()` | Navigate history. Does nothing while a `mutate()` is pending. |
| `canUndo` / `canRedo` | Whether undo/redo is available. Reads `false` while a `mutate()` is pending. Reactive in Svelte 5 templates and runes. |
| `when(condition)` | Conditional subscription |
