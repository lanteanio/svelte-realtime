# Batching

Group multiple RPC calls into a single WebSocket frame to save request frames.

```svelte
<script>
  import { batch } from 'svelte-realtime/client';
  import { createBoard, addColumn, addCard } from '$live/boards';

  async function setupBoard() {
    const [board, column, card] = await batch(() => [
      createBoard('My Board'),
      addColumn('To Do'),
      addCard('First task')
    ]);
  }
</script>
```

By default, calls in a batch run in parallel on the server. Pass `{ sequential: true }` when order matters:
<!-- doc-code: ambient names="batch" -->
```js
const [board, column] = await batch(() => [
  createBoard('My Board'),
  addColumn(boardId, 'To Do')
], { sequential: true });
```

Each sent call resolves or rejects when its own answer arrives, so you can use the result of a fast call while a slow one runs. The promise of `batch()` settles after the last of them, with the results in your order or with the first error.

**A rejected batch is not undone.** The other calls may have run. Keep their promises to see which did:

<!-- doc-code: ambient names="batch,createBoard,addColumn" -->
```js
let calls;
await batch(() => calls = [createBoard('My Board'), addColumn('To Do')]).catch(() => {});
const [board, column] = await Promise.allSettled(calls);
if (column.status === 'rejected') console.warn(column.reason.code);
```

For writes that belong together, use one function that makes them in a database transaction.

Both the client and the server enforce a limit of 50 calls per batch.

Promise-returning RPCs reject with `RpcError` code `INVALID_REQUEST` if the arguments cannot be serialized as JSON. Common causes include a nested `BigInt`, a cycle or a throwing `toJSON`.

The error's `cause` holds the original exception. Nothing is sent or queued. This applies to regular calls, `.fresh()`, `.with()`, binary RPC metadata and offline calls.

The client captures object arguments as JSON once at call time. If any call fails to serialize, `batch()` rejects all collected calls before sending the frame.

You can wrap writes in `batch()` even when there's only one call. A single call uses an ordinary RPC frame and reply. The client adds a batch envelope only for two or more calls.

## Batch limits

An incoming batch with more than 50 calls takes one RPC admission slot. If configured, `beforeExecute(ws, '__batch__', [])` runs once so the connection's rate limit applies.

The server sends one `INVALID_REQUEST` on `__rpc` / `__batch` without inspecting or echoing entries. Even if admission or the hook refuses the batch, the connection closes with policy code `1008`. Outstanding calls fail promptly.

Valid batches retain a result for each call. Stream subscriptions created in one turn split automatically at that shared count and a conservative 64 KiB coalescing budget, preserving order.

Complex arguments travel separately so sizing never invokes application serialization hooks. This is a batching budget: individual requests retain the transport's payload limit, including a primitive request larger than the coalescing budget.

## Receiving answers

The server answers each member of a batch when it is ready. The same holds for the streams a page opens in one turn, which the client also sends in one frame. Small answers that are ready at the same moment share a frame. An answer of about 16 KiB or more gets a frame of its own, so several large lists together do not reach the 1 MiB at which the browser client drops a message. One answer above that size is still dropped: load such a list [in pages](pagination.md).

A connection that reads too slowly can have no room for an answer, see [`maxBackpressure`](production-limits.md#maxbackpressure-default-1mb). A stream is then refused with `OVERLOADED` as soon as there is room again, and [asks again by itself](reconnection.md#when-the-server-refuses-a-subscription). The answer of a call waits on the server and is sent, in order, once there is room.

The server keeps answers for up to 30 seconds, about 4 million characters of JSON for each connection and 64 million for each process. A call whose answer does not fit any more ends in `TIMEOUT` as soon as the connection has room, and its message says that the call ran. Treat it like any other `TIMEOUT`: repeat a write only with an [idempotency key](idempotency.md).

## Server-side batching

Use `ctx.batch(messages)` to publish individual events or `ctx.publishBatched(messages, options?)` for a wire batch. Both take an array or other iterable and map logical topics into the handler's tenant scope.

Both respect `replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy` and the development watchdog for silent topics.

Entries using `replay`, `coalesceBy` or `jitterMs` follow those paths in order. Other consecutive entries share a native or wire batch. The adapter sends one frame if all interested local subscribers support batching and receive the same events.

On platforms without native `publishBatched`, `ctx.publishBatched` falls back to `ctx.batch` or individual publishes. This drops the batch's `compress` and `onCommit` options and each entry's wire-batch `coalesceKey`. The same goes for a platform wrapper that [stores replay events itself](delta-sync.md#keep-your-own-replay-wrapper).

<!-- doc-code: ambient names="live" -->
```js
export const resetBoard = live(async (ctx, boardId) => {
  await db.boards.reset(boardId);
  ctx.batch([
    { topic: `board:${boardId}`, event: 'set', data: [] },
    { topic: `board:${boardId}:presence`, event: 'set', data: [] }
  ]);
});
```

In handlers and the testing harness, `ctx.batch()` throws `VALIDATION` for a missing argument or malformed list. Both list APIs reject non-iterable inputs, including array-like objects, with `VALIDATION` before publishing anything.

Check application callbacks before publishing a list. A transform can throw after earlier events have already gone out.

## Atomic publishing (`ctx.batch(fn)`)

`ctx.batch(fn)` buffers every `ctx.publish` inside the function, **including calls after an `await`**. When the function returns or its promise resolves, the collector publishes the buffered events together. A throw or rejection discards them all.

In this transfer, a failed database operation discards the pending debit event.

<!-- doc-code: ambient names="live" -->
```js
export const transferFunds = live(async (ctx, from, to, amount) => {
  return ctx.batch(async () => {
    ctx.publish(`account:${from}`, 'debited', { amount });
    await db.transfer(from, to, amount); // throws -> NOTHING above is published
    ctx.publish(`account:${to}`, 'credited', { amount });
    return 'ok';
  });
});
```

Outside the collector, `ctx.publish` can send before your handler finishes. Eligible publishes wait for the next microtask and leave as a group. Events leave in the order of the calls, and events of different connections never share a batch. The exported `publish()`, an event with `jitterMs` and the first `ctx.publishThrottled` of an interval leave at once and take the waiting events along first. `ctx.platform.publish` belongs to the adapter and does not wait for them, so it can overtake an earlier `ctx.publish`.

A publish does not copy its data. The object is read when the group is sent, in that microtask; `ctx.batch(fn)` reads it when `fn` has ended, and `ctx.publishThrottled` and `ctx.publishDebounced` when their timer runs. A change you make to the object in between goes out to every subscriber, for example a field you add only for the caller:

<!-- doc-code: ambient names="live, db, newEditToken" -->
```js
export const createPost = live(async (ctx, input) => {
  const post = await db.posts.insert(input);
  ctx.publish('posts', 'created', { ...post });   // a copy: later changes stay here
  post.editToken = newEditToken(post.id);
  return post;
});
```

Finish the object before you publish it, or publish a copy as above. `{ ...post }` copies one level; use `structuredClone(post)` when you also change something nested.

Client-side `batch(fn)` groups RPC calls in one frame. Once sent, each call settles independently.

The collector buffers `ctx.publish`, `ctx.batch(list)` and `ctx.publishBatched(list, options)` in call order. It validates and snapshots topic and event names, options and iterables at call time so invalid entries can fail before the flush.

These calls bypass the collector and take effect on their usual schedule.

- `ctx.publishThrottled` and `ctx.publishDebounced` use timers, publish without sequence numbers and bypass replay.
- `ctx.signal` sends directly to a peer.
- `ctx.tenant(id).publish` explicitly publishes across tenants.

Buffered events follow the usual publish and batch paths, including tenant scoping, redaction, transforms, replay routing, coalescing and wire batching. If collectors nest, the inner collector flushes into the outer one.

The collector returns the function's return value.
