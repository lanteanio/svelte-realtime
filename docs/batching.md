# Batching

Group multiple RPC calls into a single WebSocket frame to reduce round trips.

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

Each sent call resolves or rejects independently. Batches are limited to 50 calls, enforced client-side before sending and server-side. Promise-returning RPCs reject with `RpcError` code `INVALID_REQUEST` when arguments cannot be serialized as JSON (including nested `BigInt`, cycles, or a throwing `toJSON`).

The original error is available as `cause`; no request is sent or queued. This applies to regular calls, `.fresh()`, `.with()`, binary RPC metadata, and offline calls. Object arguments are captured as JSON once at call time. If one collected call cannot serialize, `batch()` rejects all collected calls before sending its frame.

A `batch()` containing only one call sends a bare RPC frame (no batch envelope) and the server replies through the normal RPC path - so the defensive "always wrap writes in batch() for symmetry" pattern pays no envelope overhead. Batches of 2+ keep the envelope.

## Batch limits

RPC batches accept at most 50 calls. An oversized incoming batch returns one batch-level `INVALID_REQUEST` reply on `__rpc` / `__batch`, without inspecting or echoing its entries. It takes one RPC admission place and invokes `beforeExecute(ws, '__batch__', [])` once when configured, so the same connection rate gate applies. The malformed connection then ends with policy close `1008`, including when admission or the hook refuses it; outstanding calls on that connection fail promptly.

Valid batches retain a result for each call. Stream subscriptions created in one turn split automatically at that shared count and a conservative 64 KiB coalescing budget, preserving order.

Complex arguments travel separately so sizing never invokes application serialization hooks. This is a batching budget: individual requests retain the transport's payload limit, including a primitive request larger than the coalescing budget.

## Server-side batching

Use `ctx.batch(messages)` to publish individual events, or `ctx.publishBatched(messages, options?)` for a wire batch. Both accept an array or iterable (non-iterable or array-like values throw `VALIDATION` before anything is published), map logical topics into the handler's tenant scope, and honor every stream declaration (`replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`, and the dev silent-topic watchdog).

Members targeting `replay`, `coalesceBy`, or `jitterMs` divert through those paths in order while remaining contiguous members share one native batch or wire batch (the adapter sends one frame when all interested local subscribers support batching and receive the same event list). On a custom platform without native `publishBatched`, `ctx.publishBatched` falls back to `ctx.batch` / per-entry publish, dropping batch-level `compress` and per-entry wire-batch `coalesceKey`.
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

Calling `ctx.batch()` without an argument or passing a malformed list throws `VALIDATION` in both handlers and the testing harness. Validate application callbacks before publishing a list. A later transform can throw after earlier events have already been sent.

## Atomic publishing (`ctx.batch(fn)`)

Pass a function instead of a list and `ctx.batch` becomes an all-or-nothing collector: every `ctx.publish` the function makes - **including after `await`s** - is buffered, published together when the function returns (or its promise resolves), and dropped entirely when it throws (or rejects). A rejected handler never leaves a partial publish trail:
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

Two contrasts worth knowing:

- **Bare `ctx.publish` can send before your handler finishes.** A single worker groups eligible publishes until the next microtask. Multi-worker calls reach the adapter immediately so the caller can catch a refused publish. Inside `ctx.batch(fn)` the publishes are held across awaits precisely so a post-await throw can retract them; atomicity is the point of the collector form.
- **The client-side `batch(fn)` shares the name and shape but not the failure contract**: it collects RPC calls into one frame and each settles independently. The server collector is deliberately all-or-nothing.

`ctx.publish`, `ctx.batch(list)`, and `ctx.publishBatched(list, options)` are all collected in call order (topic and event names, options, and list/wire-batch iterables are validated and snapshotted at call time so an invalid entry rejects before anything commits). `ctx.publishThrottled` / `ctx.publishDebounced` (timer-deferred, unsequenced, bypassing replay), `ctx.signal` (point-to-point), and `ctx.tenant(id).publish` (the explicit cross-tenant escape) pass through immediately. Buffered calls flush through the real publish/batch path, so tenant scoping, redaction, transform, replay routing, coalescing, and wire batching all still apply. Nesting composes: an inner collector flushes into the outer one.

The collector returns the function's return value.
